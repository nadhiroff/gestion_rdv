// Tests de la validation serveur des routes admin (phase 1.3). Lancer : node tests/validation.test.js (API locale sur :4000)
const B=(process.env.API||'http://localhost:4000')+'/api'; let ip=1, pass=0, fail=0;
if (!process.env.ADMIN_CODE_TEST) { console.error('Définissez ADMIN_CODE_TEST (code admin de la base LOCALE) : ADMIN_CODE_TEST=xxxx node '+process.argv[1]); process.exit(2); }
const call=async(m,p,b,t)=>{const r=await fetch(B+p,{method:m,headers:{'Content-Type':'application/json','X-Forwarded-For':'10.6.0.'+(ip++),...(t?{Authorization:'Bearer '+t}:{})},body:(b===undefined||b===null)?undefined:JSON.stringify(b)});let j={};try{j=await r.json()}catch{};return {s:r.status,j}};
const ok=(c,l)=>{c?pass++:fail++;console.log((c?'  ✓ ':'  ✗ ÉCHEC ')+l)};
(async()=>{
 const tok=(await call('POST','/admin/login',{code:process.env.ADMIN_CODE_TEST})).j.token;
 const base=(await call('GET','/admin/settings',null,tok)).j; const good={responsable_nom:base.responsable_nom,responsable_email:base.responsable_email,max_par_jour:base.max_par_jour,jours_fermes:base.jours_fermes};
 console.log('Réglages (PUT /admin/settings)');
 for (const [l,b] of [['corps vide',{}],['champ manquant',{responsable_nom:'x',max_par_jour:3,jours_fermes:'6'}],['maximum texte',{...good,max_par_jour:'abc'}],['maximum 0',{...good,max_par_jour:0}],['maximum 1,5',{...good,max_par_jour:1.5}],['email invalide',{...good,responsable_email:'pasunemail'}],['jour 9',{...good,jours_fermes:'9'}],['7 jours fermés',{...good,jours_fermes:'0,1,2,3,4,5,6'}],['injection',{...good,jours_fermes:"6'; DROP TABLE bookings;--"}],['nom 500 car.',{...good,responsable_nom:'x'.repeat(500)}]]){
   const r=await call('PUT','/admin/settings',b,tok); ok(r.s===400,`${l} → ${r.s} « ${r.j.error} »`);
 }
 const g=await call('PUT','/admin/settings',good,tok); ok(g.s===200,'réglages valides (inchangés) → 200');
 console.log('Périodes bloquées');
 for (const [l,b] of [['vide',{}],['date 2027-02-30',{date_debut:'2027-02-30'}],['format FR',{date_debut:'10/08/2027'}],['fin avant début',{date_debut:'2027-08-10',date_fin:'2027-08-01'}],['motif 500 car.',{date_debut:'2027-08-10',motif:'x'.repeat(500)}]]){
   const r=await call('POST','/admin/blocked-dates',b,tok); ok(r.s===400,`${l} → ${r.s} « ${r.j.error} »`);
 }
 const r404=await call('PUT','/admin/blocked-dates/abc',{date_debut:'2027-08-10'},tok); ok(r404.s===404,'identifiant non numérique → 404');
 console.log('Règles spéciales');
 for (const [l,b] of [['date seule (aucun élément)',{date_debut:'2027-08-10'}],['email invalide',{date_debut:'2027-08-10',responsable_email:'xx'}],['maximum négatif',{date_debut:'2027-08-10',max_par_jour:-1}],['maximum texte',{date_debut:'2027-08-10',max_par_jour:'beaucoup'}],['fin avant début',{date_debut:'2027-08-10',date_fin:'2027-08-01',max_par_jour:2}]]){
   const r=await call('POST','/admin/date-overrides',b,tok); ok(r.s===400,`${l} → ${r.s} « ${r.j.error} »`);
 }
 const okO=await call('POST','/admin/date-overrides',{date_debut:'2027-08-10',max_par_jour:2,motif:'__VAL__'},tok); ok(okO.s===201,'règle valide → 201');
 if (okO.j.id) await call('DELETE',`/admin/date-overrides/${okO.j.id}`,null,tok);
 console.log('Sans connexion');
 ok((await call('PUT','/admin/settings',good)).s===401,'PUT réglages sans jeton → 401');
 ok((await call('POST','/admin/blocked-dates',{date_debut:'2027-08-10'})).s===401,'POST période sans jeton → 401');
 console.log(`\n${pass} réussis, ${fail} échoués`); process.exit(fail?1:0);
})().catch(e=>{console.error(e);process.exit(1)});
