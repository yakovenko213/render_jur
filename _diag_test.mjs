import { initializeApp } from "https://www.gstatic.com/firebasejs/13.1.0/firebase-app.js";
import { getFunctions, httpsCallable } from "https://www.gstatic.com/firebasejs/13.1.0/firebase-functions.js";

const firebaseConfig = {
  apiKey: "AIzaSyDeocSI5Gkp5U9SsrPZgcyygA2r77_NZRs",
  authDomain: "cab-jurista.firebaseapp.com",
  projectId: "cab-jurista",
  storageBucket: "cab-jurista.firebasestorage.app",
  messagingSenderId: "1067620277266",
  appId: "1:1067620277266:web:bafb779dda98ebf95b8ccb"
};

const app = initializeApp(firebaseConfig);
const functions = getFunctions(app, "europe-west1");

try {
  const diag = httpsCallable(functions, "diag");
  const result = await diag();
  console.log("DIAG RESULT:", JSON.stringify(result.data, null, 2));
} catch (e) {
  console.log("DIAG ERROR:", e.message);
  console.log("CODE:", e.code);
}
