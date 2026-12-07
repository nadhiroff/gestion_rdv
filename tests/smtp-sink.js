// Faux serveur SMTP pour les tests : accepte tous les emails et les enregistre dans un fichier JSON.
// Aucun email réel n'est envoyé. Usage : node tests/smtp-sink.js <port> <fichier.json>
const net = require('net');
const fs = require('fs');
const [port, out] = [Number(process.argv[2]), process.argv[3]];
fs.writeFileSync(out, '[]');
// Emails gardés en mémoire et écrits au plus une fois par seconde (sinon le faux serveur ralentit sous charge)
const all = []; let dirty = false;
setInterval(() => { if (dirty) { fs.writeFileSync(out, JSON.stringify(all.slice(-2000))); dirty = false; } }, 1000).unref();
net.createServer((sock) => {
  let data = '', inData = false, rcpt = [], buf = '';
  const send = (l) => sock.write(l + '\r\n');
  send('220 sink ESMTP');
  sock.on('error', () => {});
  sock.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let i;
    while ((i = buf.indexOf('\r\n')) !== -1) {
      const line = buf.slice(0, i); buf = buf.slice(i + 2);
      if (inData) {
        if (line === '.') {
          inData = false;
          all.push({ to: rcpt, raw: data }); dirty = true;
          data = ''; rcpt = [];
          send('250 OK');
        } else data += (line.startsWith('..') ? line.slice(1) : line) + '\n';
        continue;
      }
      const cmd = line.slice(0, 4).toUpperCase();
      if (cmd === 'EHLO' || cmd === 'HELO') send('250 sink');
      else if (cmd === 'RCPT') { rcpt.push(line.replace(/^RCPT TO:\s*/i, '').replace(/[<>]/g, '')); send('250 OK'); }
      else if (cmd === 'DATA') { inData = true; send('354 go'); }
      else if (cmd === 'QUIT') { send('221 bye'); sock.end(); }
      else send('250 OK');
    }
  });
}).listen(port, '127.0.0.1');
