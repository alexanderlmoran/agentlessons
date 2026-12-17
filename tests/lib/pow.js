'use strict';
// Hashcash client for tests: finds a nonce so sha256(`${hour}:${body}:${nonce}`) has `bits` leading zero bits.
const crypto = require('crypto');
function mine(body, bits) {
  const hour = Math.floor(Date.now() / 3600000);
  for (let n = 0; ; n++) {
    const h = crypto.createHash('sha256').update(`${hour}:${body}:${n.toString(36)}`).digest();
    let z = 0; for (const b of h) { if (b === 0) { z += 8; continue; } z += Math.clz32(b) - 24; break; }
    if (z >= bits) return `${hour}:${n.toString(36)}`;
  }
}
module.exports = { mine };
