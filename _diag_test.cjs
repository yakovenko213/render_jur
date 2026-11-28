const { getFunctions, httpsCallable } = require('./functions/node_modules/firebase-functions');
const { initializeApp } = require('./functions/node_modules/firebase-admin');

// firebase-functions SDK needs a firebase app context; use admin to init
const admin = require('./functions/node_modules/firebase-admin');
if (!admin.apps.length) {
  admin.initializeApp({
    projectId: 'cab-jurista',
    // Use the CLI's auth via GOOGLE_APPLICATION_CREDENTIALS if available, else anonymous
  });
}

// The firebase-functions client SDK expects a Firebase app with auth.
// Since we have no user auth, we call the raw HTTP endpoint with the callable protocol.
const https = require('https');

function callFunction(name, data) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(data);
    const req = https.request({
      hostname: 'europe-west1-cab-jurista.cloudfunctions.net',
      path: '/' + name,
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body)
      }
    }, res => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => resolve({ status: res.statusCode, body: d }));
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

(async () => {
  // diag function doesn't require auth, so call it directly
  const r = await callFunction('diag', {});
  console.log('STATUS:', r.status);
  console.log('BODY:', r.body);
})();
