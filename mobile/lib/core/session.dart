import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:image_picker/image_picker.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../models/json.dart';
import '../models/user.dart';
import 'api.dart';
import 'firebase_login.dart';
import 'realtime.dart';

/// The signed-in account (JWT + user), saved on the device. Widgets listen
/// to it to rebuild when the profile changes or the user signs out.
class Session extends ChangeNotifier {
  Session._();
  static final Session instance = Session._();

  String? token;
  User? user;

  /// Why the server ended the last session (e.g. account suspended), shown
  /// once on the sign-in screen.
  String? endedReason;

  bool get loggedIn => token != null && user != null;
  String get role => user?.role ?? 'client';

  Future<void> load() async {
    final prefs = await SharedPreferences.getInstance();
    token = prefs.getString('token');
    final saved = prefs.getString('user');
    if (saved != null) {
      try {
        user = User.fromJson(asJson(jsonDecode(saved)));
      } catch (_) {
        user = null;
      }
    }
    if (user == null) token = null;
  }

  Future<void> _save() async {
    final prefs = await SharedPreferences.getInstance();
    if (token == null || user == null) {
      await prefs.remove('token');
      await prefs.remove('user');
    } else {
      await prefs.setString('token', token!);
      await prefs.setString('user', jsonEncode(user!.toJson()));
    }
  }

  Future<void> _start(dynamic body) async {
    final json = asJson(body);
    token = json['token']?.toString();
    user = User.fromJson(asJson(json['user']));
    endedReason = null;
    await _save();
    Realtime.instance.connect(token!);
    notifyListeners();
  }

  Future<void> _setUser(dynamic body) async {
    user = User.fromJson(asJson(body));
    await _save();
    notifyListeners();
  }

  /// With Firebase (see `firebase_login.dart`) Firebase checks the password
  /// and the backend turns the sign-in into a session; otherwise the
  /// backend checks it itself. Throws [VerificationNeeded] while the
  /// account's email address isn't confirmed yet.
  Future<void> login(String email, String password) async {
    if (FirebaseLogin.active) {
      try {
        final idToken = await FirebaseLogin.signIn(email, password);
        return await _exchange(idToken, email: email, password: password);
      } on ApiError catch (e) {
        // Not a Firebase password problem (network, suspended…): show it.
        if (!(e.code?.startsWith('firebase_') ?? false)) rethrow;
        // An account the server hasn't copied into Firebase yet.
        try {
          return await _backendLogin(email, password);
        } on ApiError catch (backend) {
          if (backend.status == 401 || backend.code == 'use_firebase') throw e;
          rethrow;
        }
      }
    }
    await _backendLogin(email, password);
  }

  Future<void> _backendLogin(String email, String password) async {
    try {
      await _start(await Api.post('/api/auth/login', {'email': email.trim(), 'password': password}));
    } on ApiError catch (e) {
      if (e.code != 'email_unverified') rethrow;
      throw VerificationNeeded(email: email.trim().toLowerCase(), password: password, byLink: e.details['method'] == 'link');
    }
  }

  /// Firebase sign-in → Handyman session, unless the email isn't confirmed.
  Future<void> _exchange(String idToken, {required String email, required String password, Json? profile}) async {
    try {
      await _start(await Api.post('/api/auth/firebase', {'idToken': idToken, if (profile != null) 'profile': profile}));
    } on ApiError catch (e) {
      if (e.code != 'email_unverified') rethrow;
      throw VerificationNeeded(email: email.trim().toLowerCase(), password: password, byLink: true, firebase: true);
    }
  }

  /// Creates the account. It can't be used until its email address is
  /// confirmed, so this always ends in [VerificationNeeded] (a link or a
  /// 6-digit code was emailed), except for an account confirmed earlier.
  Future<void> register(
      {required String name, required String email, required String password, required String role, String phone = '', String city = ''}) async {
    final profile = {
      'name': name.trim(),
      'role': role,
      if (phone.trim().isNotEmpty) 'phone': phone.trim(),
      if (city.trim().isNotEmpty) 'city': city.trim(),
    };
    if (FirebaseLogin.active) {
      final idToken = await FirebaseLogin.signUp(email, password);
      return _exchange(idToken, email: email, password: password, profile: profile);
    }
    final body = asJson(await Api.post('/api/auth/register', {...profile, 'email': email.trim(), 'password': password}));
    if (body['token'] != null) return _start(body);
    throw VerificationNeeded(
      email: str(body['email'], email.trim().toLowerCase()),
      password: password,
      byLink: body['verify'] == 'link',
      minutes: integer(body['minutes'], 30),
      devCode: body['devCode']?.toString(),
    );
  }

  /// Finishes sign-up with the 6-digit code from the email.
  Future<void> verifyCode(String email, String code) async => _start(await Api.post('/api/auth/verify-email', {'email': email.trim(), 'code': code.trim()}));

  /// After the person opened the link: signs them in if the address is now
  /// confirmed, else throws [VerificationNeeded] again.
  Future<void> continueAfterLink(VerificationNeeded v) async {
    if (v.firebase && FirebaseLogin.signedIn) {
      return _exchange(await FirebaseLogin.freshToken(), email: v.email, password: v.password);
    }
    await login(v.email, v.password);
  }

  /// Emails the link or code again. Returns a new demo code when the
  /// server has no email set up.
  Future<String?> resendVerification(VerificationNeeded v) async {
    if (v.firebase && FirebaseLogin.active) {
      await FirebaseLogin.sendVerification(v.email, v.password);
      return null;
    }
    final res = asJson(await Api.post('/api/auth/resend-verification', {'email': v.email, if (v.byLink) 'password': v.password}));
    return res['devCode']?.toString();
  }

  /// Starts a password reset. Returns `{firebase: true}` when a reset link
  /// was emailed (by Firebase, from the app or via the server); otherwise a
  /// 6-digit code was (the answer includes `devCode` outside production
  /// without an email server).
  Future<Json> forgotPassword(String email) async {
    if (FirebaseLogin.active) {
      await FirebaseLogin.sendReset(email);
      return {'ok': true, 'firebase': true};
    }
    final res = asJson(await Api.post('/api/auth/forgot-password', {'email': email.trim()}));
    // The server had Firebase email a reset link.
    if (res['method'] == 'link') return {...res, 'firebase': true};
    return res;
  }

  Future<void> resetPassword({required String email, required String code, required String newPassword}) async {
    final body = asJson(await Api.post('/api/auth/reset-password', {'email': email.trim(), 'code': code.trim(), 'newPassword': newPassword}));
    if (body['token'] != null) await _start(body);
  }

  Future<void> changePassword(String current, String next) async {
    if (FirebaseLogin.signedIn) return FirebaseLogin.changePassword(current, next);
    await Api.post('/api/auth/change-password', {'currentPassword': current, 'newPassword': next});
  }

  /// Re-reads the account after anything that changes it server-side
  /// (wallet movements, verification, ratings).
  Future<void> refresh() async {
    if (token == null) return;
    try {
      final res = await Api.map('/api/users/me');
      if (res.isNotEmpty) await _setUser(res);
    } catch (_) {
      // Best effort: keep the cached account.
    }
  }

  Future<void> updateProfile(Json fields) async => _setUser(await Api.patch('/api/users/me', fields));

  Future<void> uploadAvatar(XFile file) async => _setUser(await Api.upload('/api/users/me/avatar', files: {
        'avatar': [file]
      }));

  Future<void> addPortfolio(List<XFile> files) async => _setUser(await Api.upload('/api/users/me/portfolio', files: {'images': files}));

  Future<void> removePortfolio(String file) async => _setUser(await Api.delete('/api/users/me/portfolio/$file'));

  // ---------------------------------------------------------- favourites

  bool isFavorite(String type, String id) => (type == 'tool' ? user?.favoriteTools : user?.favoriteTechnicians)?.contains(id) ?? false;

  /// Saves or un-saves a technician or tool; returns the new state.
  Future<bool> toggleFavorite(String type, String id) async {
    final res = asJson(await Api.post('/api/users/me/favorites', {'type': type, 'id': id}));
    final saved = res['saved'] == true;
    final u = user;
    if (u != null) {
      List<String> next(List<String> list) => saved ? {...list, id}.toList() : list.where((x) => x != id).toList();
      user = User.fromJson({
        ...u.toJson(),
        if (type == 'tool') 'favoriteTools': next(u.favoriteTools) else 'favoriteTechnicians': next(u.favoriteTechnicians),
      });
      await _save();
      notifyListeners();
    }
    return saved;
  }

  /// Local wallet balance update pushed by the server after a movement.
  void setBalance(double balance) {
    final u = user;
    if (u == null || u.walletBalance == balance) return;
    user = User.fromJson({...u.toJson(), 'walletBalance': balance});
    _save();
    notifyListeners();
  }

  Future<void> logout() async {
    Realtime.instance.disconnect();
    FirebaseLogin.signOut();
    token = null;
    user = null;
    await _save();
    notifyListeners();
  }

  /// Called by the API client on 401 / suspension.
  void endedByServer([String? reason]) {
    if (!loggedIn) return;
    endedReason = reason ?? 'Your session expired. Please sign in again.';
    logout();
  }
}

/// Device-local preferences: theme mode and whether the intro was seen.
class Settings extends ChangeNotifier {
  Settings._();
  static final Settings instance = Settings._();

  ThemeMode themeMode = ThemeMode.system;
  bool introSeen = false;

  Future<void> load() async {
    final prefs = await SharedPreferences.getInstance();
    themeMode = ThemeMode.values.firstWhere((m) => m.name == prefs.getString('themeMode'), orElse: () => ThemeMode.system);
    introSeen = prefs.getBool('introSeen') ?? false;
  }

  Future<void> setThemeMode(ThemeMode mode) async {
    themeMode = mode;
    notifyListeners();
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString('themeMode', mode.name);
  }

  Future<void> finishIntro() async {
    introSeen = true;
    notifyListeners();
    final prefs = await SharedPreferences.getInstance();
    await prefs.setBool('introSeen', true);
  }
}

/// Sign-up or sign-in stopped until the email address is confirmed, by the
/// link ([byLink]) or the 6-digit code that was emailed.
class VerificationNeeded implements Exception {
  final String email;
  final String password;
  final bool byLink;
  final bool firebase; // signed in with Firebase in this app
  final int minutes;
  final String? devCode; // no email server (local/demo): the code itself
  const VerificationNeeded({required this.email, required this.password, required this.byLink, this.firebase = false, this.minutes = 30, this.devCode});

  @override
  String toString() => 'Confirm your email address to continue.';
}
