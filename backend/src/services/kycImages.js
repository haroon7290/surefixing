// Photos of identity documents. They are never public: the API gives the
// owner and the admins links that are signed and stop working after a few
// minutes, and nothing else opens the files.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const config = require('../config');
const Kyc = require('../models/Kyc');
const { uploadDir, kycDir } = require('../middleware/upload');

const FIELDS = ['idFrontImage', 'idBackImage', 'selfieImage'];
const LINK_MINUTES = 15;

function sign(name, expires) {
  return crypto.createHmac('sha256', config.jwtSecret).update(`kyc-image:${name}:${expires}`).digest('hex');
}

// The app loads any image from /uploads/<value>, so the link is written
// relative to that and works in versions of the app already installed.
function linkTo(name, now = Date.now()) {
  if (!name) return '';
  const expires = now + LINK_MINUTES * 60 * 1000;
  return `private/${encodeURIComponent(name)}?expires=${expires}&signature=${sign(name, expires)}`;
}

function isValid(name, { expires, signature }) {
  if (!(Number(expires) > Date.now())) return false;
  const given = Buffer.from(String(signature || ''));
  const wanted = Buffer.from(sign(name, expires));
  return given.length === wanted.length && crypto.timingSafeEqual(given, wanted);
}

// GET /uploads/private/:name?expires=&signature=
function serve(req, res) {
  const { name } = req.params;
  if (!isValid(name, req.query)) return res.status(403).json({ error: 'This link has expired. Reload the page.' });
  res.set('Cache-Control', 'private, no-store');
  return res.sendFile(path.basename(name), { root: kycDir }, (err) => {
    if (err && !res.headersSent) res.status(404).json({ error: 'Image not found' });
  });
}

// A verification record as the owner or an admin sees it.
function serializeKyc(kyc) {
  const json = kyc.toJSON();
  for (const field of FIELDS) json[field] = linkTo(kyc[field]);
  return json;
}

function removeKycImage(name) {
  if (name) fs.unlink(path.join(kycDir, path.basename(String(name))), () => {});
}

// Photos sent before this folder existed are still among the public ones:
// moves them. Run on start-up, before the server takes requests.
async function moveOldImages() {
  let moved = 0;
  for (const kyc of await Kyc.find().select(FIELDS.join(' '))) {
    for (const name of FIELDS.map((f) => kyc[f]).filter(Boolean)) {
      try {
        await fs.promises.rename(path.join(uploadDir, path.basename(name)), path.join(kycDir, path.basename(name)));
        moved += 1;
      } catch (err) {
        if (err.code !== 'ENOENT') throw err; // already moved, or lost with an old server's disk
      }
    }
  }
  return moved;
}

module.exports = { FIELDS, LINK_MINUTES, linkTo, serve, serializeKyc, removeKycImage, moveOldImages };
