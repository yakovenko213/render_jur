
    import { initializeApp } from "https://www.gstatic.com/firebasejs/13.1.0/firebase-app.js";
    import { getAuth, signInWithEmailAndPassword, signOut, onAuthStateChanged, setPersistence, browserLocalPersistence } from "https://www.gstatic.com/firebasejs/13.1.0/firebase-auth.js";
    import { getFirestore, collection, doc, setDoc, getDoc, getDocs, deleteDoc, writeBatch } from "https://www.gstatic.com/firebasejs/13.1.0/firebase-firestore.js";
    import { getFunctions, httpsCallable } from "https://www.gstatic.com/firebasejs/13.1.0/firebase-functions.js";
    import { getStorage, ref, uploadBytes, getBlob, deleteObject } from "https://www.gstatic.com/firebasejs/13.1.0/firebase-storage.js";
    const firebaseConfig={apiKey:"AIzaSyDeocSI5Gkp5U9SsrPZgcyygA2r77_NZRs",authDomain:"cab-jurista.firebaseapp.com",projectId:"cab-jurista",storageBucket:"cab-jurista.firebasestorage.app",messagingSenderId:"1067620277266",appId:"1:1067620277266:web:bafb779dda98ebf95b8ccb"};
    const app=initializeApp(firebaseConfig),auth=getAuth(app),db=getFirestore(app),storage=getStorage(app),functions=getFunctions(app,'europe-west1');
    const authScreen=document.querySelector('#auth-screen'),authForm=document.querySelector('#auth-form'),authLogin=document.querySelector('#auth-login'),authPassword=document.querySelector('#auth-password'),authError=document.querySelector('#auth-error');
    document.body.setAttribute('data-locked','true');
    let resolveReady,readyResolved=false;const ready=new Promise(resolve=>{resolveReady=resolve});
    const showApp=user=>{authScreen.classList.add('hidden');document.body.removeAttribute('data-locked');if(!readyResolved){readyResolved=true;resolveReady(user);window.dispatchEvent(new Event('firebase-ready'))}};
    const showLogin=()=>{authScreen.classList.remove('hidden');document.body.setAttribute('data-locked','true')};
    setPersistence(auth,browserLocalPersistence).catch(error=>console.warn('Firebase persistence:',error));
    onAuthStateChanged(auth,async user=>{if(user?.email==='admin@cab-jurista.local')showApp(user);else{if(user)await signOut(auth);showLogin()}});
    authForm.addEventListener('submit',async event=>{event.preventDefault();authError.textContent='';const button=authForm.querySelector('button');if(authLogin.value.trim().toLowerCase()!=='admin'){authError.textContent='Неправильний логін або пароль.';return}button.disabled=true;button.textContent='Входимо…';try{await signInWithEmailAndPassword(auth,'admin@cab-jurista.local',authPassword.value)}catch{authError.textContent='Неправильний логін або пароль.';authPassword.value='';authPassword.focus()}finally{button.disabled=false;button.textContent='Увійти'}});
    document.querySelector('#logout-button').addEventListener('click',async()=>{await signOut(auth);location.reload()});
    // Спільний корінь даних: не залежить від uid акаунта, тому localhost
    // бачить ті самі дані, що й продакшен (uid міг змінитися після
    // перестворення акаунта). Старі дані з users/{uid} мігрують автоматично.
    const DATA_ROOT='appData/main';
    const legacyPath=async(...parts)=>{const user=await ready;return ['users',user.uid,...parts]};
    const documentRef=id=>doc(db,DATA_ROOT,'documents',id);
    const usageRef=id=>doc(db,DATA_ROOT,'usage',id);
    const migrateCollection=async(name)=>{try{const target=await getDocs(collection(db,DATA_ROOT,name));if(target.size)return;const legacy=await getDocs(collection(db,...await legacyPath(name)));const batch=writeBatch(db);legacy.docs.forEach(item=>batch.set(doc(db,DATA_ROOT,name,item.id),item.data()));if(legacy.size)await batch.commit()}catch(error){console.error(`Migrate ${name}:`,error)}};
    window.firebaseData={
      ready,
      async listTelegramClients(){return (await httpsCallable(functions,'listTelegramClients')()).data.clients||[]},
      async listPayments(){return (await httpsCallable(functions,'listPayments')()).data.payments||[]},
      async confirmPayment(invoiceId){return (await httpsCallable(functions,'confirmPayment')({invoiceId})).data},
      async listTelegramChats(){return (await httpsCallable(functions,'listTelegramChats')()).data.chats||[]},
      async sendTelegramMessage(id,chatId,text){return (await httpsCallable(functions,'sendTelegramMessage')({id,chatId,text})).data},
      async saveTelegramAiSettings(settings){return (await httpsCallable(functions,'saveTelegramAiSettings')(settings)).data},
      async saveDocument(item){const user=await ready,path=`users/${user.uid}/documents/${item.id}.pdf`;if(item.pdfBlob)await uploadBytes(ref(storage,path),item.pdfBlob,{contentType:'application/pdf'});const data={...item,pdfPath:path};delete data.pdfBlob;await setDoc(documentRef(item.id),data);return data},
      async listDocuments(){await migrateCollection('documents');const snap=await getDocs(collection(db,DATA_ROOT,'documents'));return snap.docs.map(item=>item.data()).sort((a,b)=>b.createdAt-a.createdAt)},
      async getDocument(id){const snap=await getDoc(documentRef(id));return snap.exists()?snap.data():null},
      async getDocumentPdf(path){if(!path)return null;return getBlob(ref(storage,path))},
      async deleteDocument(id){const snap=await getDoc(documentRef(id));if(snap.exists()&&snap.data().pdfPath)await deleteObject(ref(storage,snap.data().pdfPath)).catch(()=>{});await deleteDoc(documentRef(id))},
      async saveUsage(item){await setDoc(usageRef(String(item.timestamp)),item)},
      async listUsage(){await migrateCollection('usage');const snap=await getDocs(collection(db,DATA_ROOT,'usage'));return snap.docs.map(item=>item.data())},
      async saveSources(urls){await setDoc(doc(db,DATA_ROOT,'settings','sources'),{urls,updatedAt:Date.now()})},
      async getSources(){const snap=await getDoc(doc(db,DATA_ROOT,'settings','sources'));return snap.exists()?(snap.data().urls||[]):[]},
      async saveLibraryFile(file,type){const user=await ready,id=crypto.randomUUID(),path=`users/${user.uid}/library/${id}-${file.name}`;await uploadBytes(ref(storage,path),file,{contentType:file.type||'application/octet-stream'});await setDoc(doc(db,DATA_ROOT,'library',id),{id,name:file.name,size:file.size,type,path,category:type,createdAt:Date.now()});return{id,path}},
      async listLibraryFiles(){await migrateCollection('library');const snap=await getDocs(collection(db,DATA_ROOT,'library'));return snap.docs.map(item=>item.data())},
      async getLibraryBlob(path){return getBlob(ref(storage,path))},
      async deleteLibraryFile(item){await deleteObject(ref(storage,item.path)).catch(()=>{});await deleteDoc(doc(db,DATA_ROOT,'library',item.id))}
    };
    ready.catch(error=>{console.error('Firebase:',error);window.dispatchEvent(new CustomEvent('firebase-error',{detail:error}))});
  