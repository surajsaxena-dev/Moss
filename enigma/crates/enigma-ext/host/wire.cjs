// Messages in the frames of the Language Server Protocol: a "Content-Length", and JSON. The way to Enigma
// and to the debug adapters have the same frames.
'use strict';

class Wire {
  constructor(from, to, onMessage) {
    this.to = to;
    let have = Buffer.alloc(0);
    let need = -1;
    from.on('data', (chunk) => {
      have = have.length ? Buffer.concat([have, chunk]) : chunk;
      for (;;) {
        if (need < 0) {
          const end = have.indexOf('\r\n\r\n');
          if (end === -1) return;
          need = Number(/content-length:\s*(\d+)/i.exec(have.toString('latin1', 0, end))?.[1] ?? 0);
          have = have.subarray(end + 4);
        }
        if (have.length < need) return;
        const body = have.subarray(0, need);
        have = have.subarray(need);
        need = -1;
        let message;
        try {
          message = JSON.parse(body.toString('utf8'));
        } catch {
          // Some adapters print other text between their frames.
          continue;
        }
        onMessage(message);
      }
    });
  }
  write(message) {
    const body = Buffer.from(JSON.stringify(message), 'utf8');
    this.to.write(`Content-Length: ${body.length}\r\n\r\n`);
    this.to.write(body);
  }
}

module.exports = { Wire };
