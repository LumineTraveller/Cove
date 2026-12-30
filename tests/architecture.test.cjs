const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const ts = require('typescript');
const root = path.resolve(__dirname,'..');
const contracts = require('../baseline/integration-contracts.json');
const read = file => fs.readFileSync(path.join(root,file),'utf8').replace(/\r\n/g,'\n');
// The original relocation hashes remain immutable. Only fixed, reviewed
// native extension allowlists may use separately documented replacement hashes.
const screenEncoderReleaseAllowlist = new Map([
  ['apps/mobile/android/app/src/main/java/com/oney/WebRTCModule/CoveScreenModule.java','0e7b57f5ac626d2e87fe629c8bfddc5a002596091ee636b93e97b03353d2985d'],
  ['apps/mobile/android/app/src/main/java/com/oney/WebRTCModule/CoveScreenRuntime.java','05ca55a1a9c4e19a9cc45ea2f5d66f3610dbc83834dda1497e20278e2ad97de1'],
  ['apps/mobile/android/build-logic/src/main/java/com/cove/instrumentation/ScreenSharingVisitor.java','2bc0e6ca2d91aa0afa3e8e32a83ff88efa5cdb3bf67c79c6e2d01a6ccef3959c'],
  ['apps/mobile/android/build-logic/src/main/java/com/cove/instrumentation/ScreenSharingVisitorFactory.java','db43b6bb8c5be2bc79ace0daeef96842fb5b1877168ea01b3ee2ced1f54b1817'],
  ['apps/mobile/android/build-logic/src/test/java/com/cove/instrumentation/ScreenSharingVisitorTest.java','81cf4214d2398993fc1c11a56f8de468f9be8972f87a656cf2dfec46ee3fbd05'],
]);
function screenEncoderReleaseOverrides(evidence, originalHashes) {
  assert.ok(evidence && typeof evidence === 'object','missing documented screen encoder release evidence');
  assert.equal(evidence.baseCommit,'eda5986');
  assert.equal(evidence.releaseVersion,'0.8.2');
  assert.ok(Array.isArray(evidence.modifiedOriginal),'screen encoder exceptions must be an array');
  const overrides = new Map();
  for (const entry of evidence.modifiedOriginal) {
    assert.ok(entry && typeof entry === 'object','invalid screen encoder exception');
    assert.ok(screenEncoderReleaseAllowlist.has(entry.path),'native exception is outside the screen encoder allowlist: '+entry.path);
    assert.ok(!overrides.has(entry.path),'duplicate native exception: '+entry.path);
    const original = screenEncoderReleaseAllowlist.get(entry.path);
    assert.equal(originalHashes.get(entry.path),original,'original native baseline changed: '+entry.path);
    assert.equal(entry.baseSha256,original,'native exception does not preserve its original hash: '+entry.path);
    assert.match(entry.sha256,/^[a-f0-9]{64}$/,'invalid replacement native hash: '+entry.path);
    assert.notEqual(entry.sha256,entry.baseSha256,'native exception must document an actual change: '+entry.path);
    assert.ok(typeof entry.reason === 'string' && entry.reason.trim(),'native exception requires a reviewable reason: '+entry.path);
    overrides.set(entry.path,entry.sha256);
  }
  assert.equal(overrides.size,screenEncoderReleaseAllowlist.size,'all five screen encoder exceptions must be documented');
  return overrides;
}
const integratedCandidateAllowlist = new Map([
  ['apps/mobile/android/app/src/main/java/com/covemobile/CoveNativePackage.kt', {
    baseSha256:'a6f9d5ce72d85d9a29634b8e374d29fac405fb8fab136d878c238f381a1476d8',
    sha256:'4cd639f4f599d5cf26b8a0c405b4401143d3ceab0a9aaadfa7725ae4248910ce',
    commit:'c8307ebb6bb6d93124a693674cc11a7e1e973f19',
  }],
  ['apps/mobile/android/app/src/main/java/com/covemobile/ServerCertificateNetwork.kt', {
    baseSha256:'d75df0b106e5aed360a6f83eeba390baa9198b8cd5ab881b0d0f37a32e750cb9',
    sha256:'78f302d717994c3ec17b3325da6eaab331eda0198d1a3fd911d86169ff8e763e',
    commit:'8d8eba8d684b8b7f2458f077d553ebe067d58c02',
  }],
]);
function integratedCandidateOverrides(evidence, originalHashes) {
  assert.equal(evidence?.baseCommit,'eda598670b828b56d0b7625fb262ccb69acf15a7');
  assert.ok(Array.isArray(evidence.modifiedOriginal));
  const overrides=new Map();
  for(const entry of evidence.modifiedOriginal){
    const accepted=integratedCandidateAllowlist.get(entry.path);
    assert.ok(accepted,'candidate native exception is outside the reviewed allowlist: '+entry.path);
    assert.ok(!overrides.has(entry.path),'duplicate candidate native exception: '+entry.path);
    assert.equal(originalHashes.get(entry.path),accepted.baseSha256,'original candidate baseline changed: '+entry.path);
    for(const key of ['baseSha256','sha256','commit'])assert.equal(entry[key],accepted[key],key+': '+entry.path);
    assert.ok(typeof entry.reason==='string'&&entry.reason.trim());
    overrides.set(entry.path,entry.sha256);
  }
  assert.equal(overrides.size,integratedCandidateAllowlist.size);
  return overrides;
}
const presenceToneReleaseAllowlist = new Map([
  ['apps/mobile/android/app/src/main/java/com/covemobile/CoveNativeModule.kt', {
    baseSha256:'456bb848f165d59393fe21e466428776c325ed46102a66fe0891fb10ea73591b',
    sha256:'b7d4f135447a5100085f1cba423205d683dd41285c5b18b980d152143b1664bd',
  }],
]);
function presenceToneReleaseOverrides(evidence, originalHashes) {
  assert.equal(evidence?.baseCommit,'805f4cfba3b7c52062959df9eee7c26a78c758ee');
  assert.equal(evidence.releaseVersion,'0.8.3');
  assert.ok(Array.isArray(evidence.modifiedOriginal),'presence tone exceptions must be an array');
  const overrides=new Map();
  for(const entry of evidence.modifiedOriginal){
    const accepted=presenceToneReleaseAllowlist.get(entry.path);
    assert.ok(accepted,'presence tone exception is outside the reviewed allowlist: '+entry.path);
    assert.ok(!overrides.has(entry.path),'duplicate presence tone exception: '+entry.path);
    assert.equal(originalHashes.get(entry.path),accepted.baseSha256,'original presence tone baseline changed: '+entry.path);
    for(const key of ['baseSha256','sha256'])assert.equal(entry[key],accepted[key],key+': '+entry.path);
    assert.ok(typeof entry.reason==='string'&&entry.reason.trim(),'presence tone exception requires a reviewable reason');
    overrides.set(entry.path,entry.sha256);
  }
  assert.equal(overrides.size,presenceToneReleaseAllowlist.size,'the single presence tone exception must be documented');
  return overrides;
}
const mobileUpdateCandidateAllowlist = new Map([
  ['apps/mobile/android/app/src/main/java/com/covemobile/MobileUpdateModule.kt', {
    baseSha256:'3a52b330bfccca607b75d5b7e0eb618ab74eb697399697a49dd6b033972df18b',
    sha256:'564811cadda69f7ff3bfe22ccc752045538a88f07a11091c61c44cfc76f311b8',
  }],
  ['apps/mobile/android/app/src/test/java/com/covemobile/MobileUpdateNetworkTest.kt', {
    baseSha256:'f4e2887fb375fade99062d38143edd1efeaf545166bd298c65851673b095cb2f',
    sha256:'76a31c3bde68fbffd9b426f019b31fbd9a202d87b9026e8cca18c3fe4eee3a13',
  }],
]);
function mobileUpdateCandidateOverrides(evidence, originalHashes) {
  assert.equal(evidence?.baseCommit,'e31362ce07b316f15265daf6796730d947390b76');
  assert.ok(Array.isArray(evidence.modifiedOriginal),'mobile updater exceptions must be an array');
  const overrides=new Map();
  for(const entry of evidence.modifiedOriginal){
    const accepted=mobileUpdateCandidateAllowlist.get(entry.path);
    assert.ok(accepted,'mobile updater exception is outside the reviewed allowlist: '+entry.path);
    assert.ok(!overrides.has(entry.path),'duplicate mobile updater exception: '+entry.path);
    assert.equal(originalHashes.get(entry.path),accepted.baseSha256,'original mobile updater baseline changed: '+entry.path);
    for(const key of ['baseSha256','sha256'])assert.equal(entry[key],accepted[key],key+': '+entry.path);
    assert.ok(typeof entry.reason==='string'&&entry.reason.trim(),'mobile updater exception requires a reviewable reason');
    overrides.set(entry.path,entry.sha256);
  }
  assert.equal(overrides.size,mobileUpdateCandidateAllowlist.size,'both mobile updater exceptions must be documented');
  return overrides;
}
const mobilePreparedSoundpackReleaseAllowlist = new Map([
  ['apps/mobile/android/app/src/main/java/com/covemobile/CoveNativePackage.kt', {
    originalSha256:'a6f9d5ce72d85d9a29634b8e374d29fac405fb8fab136d878c238f381a1476d8',
    baseSha256:'4cd639f4f599d5cf26b8a0c405b4401143d3ceab0a9aaadfa7725ae4248910ce',
    sha256:'bb42db264a136dc3e27e71ede40b75196f364010a3dbefd5eb2175cf45504e8f',
  }],
]);
function mobilePreparedSoundpackReleaseOverrides(evidence, originalHashes, previousOverrides) {
  assert.equal(evidence?.baseCommit,'e31362ce07b316f15265daf6796730d947390b76');
  assert.equal(evidence.releaseCommit,'9cce11a0983c8ea62a62fef8d3ac5367e77483e9');
  assert.equal(evidence.publishedMainCommit,'5798e0ec0cc802c476505a32ff90c7795604b338');
  assert.equal(evidence.releaseVersion,'0.8.4');
  assert.equal(evidence.documentation,'docs/architecture/mobile-0.8.4-native-exception.md');
  assert.ok(Array.isArray(evidence.modifiedOriginal),'prepared soundpack exceptions must be an array');
  const overrides=new Map();
  for(const entry of evidence.modifiedOriginal){
    const accepted=mobilePreparedSoundpackReleaseAllowlist.get(entry.path);
    assert.ok(accepted,'prepared soundpack exception is outside the reviewed allowlist: '+entry.path);
    assert.ok(!overrides.has(entry.path),'duplicate prepared soundpack exception: '+entry.path);
    assert.equal(originalHashes.get(entry.path),accepted.originalSha256,'original prepared soundpack baseline changed: '+entry.path);
    assert.equal(previousOverrides.get(entry.path),accepted.baseSha256,'previous reviewed hash changed: '+entry.path);
    for(const key of ['originalSha256','baseSha256','sha256'])assert.equal(entry[key],accepted[key],key+': '+entry.path);
    assert.ok(typeof entry.reason==='string'&&entry.reason.trim(),'prepared soundpack exception requires a reviewable reason');
    overrides.set(entry.path,entry.sha256);
  }
  assert.equal(overrides.size,mobilePreparedSoundpackReleaseAllowlist.size,'the single prepared soundpack exception must be documented');
  return overrides;
}
const mobileViewerUpdateAllowlist = new Map([
  ['apps/mobile/android/app/src/main/java/com/covemobile/CoveNativePackage.kt', {
    baseSha256:'bb42db264a136dc3e27e71ede40b75196f364010a3dbefd5eb2175cf45504e8f',
    sha256:'1a848f79ab8f2116258dd326194a6757fe0ee87d0486af33840a7d4a3888b8c5',
  }],
  ['apps/mobile/android/app/src/main/java/com/covemobile/MobileUpdateModule.kt', {
    baseSha256:'564811cadda69f7ff3bfe22ccc752045538a88f07a11091c61c44cfc76f311b8',
    sha256:'4df71f73273fc01af9c34b82caf07c022f21ba17a25cbd344eb1e6512ca7b10a',
  }],
]);
const mobileAv1ViewerAllowlist = new Map([
  ['apps/mobile/android/build-logic/src/main/java/com/cove/instrumentation/ScreenSharingVisitor.java', {
    baseSha256:'a981998950bfb7e1e18f5269da171e4ec0b74bbdb0c1755be45ea8ba7579f716',
    sha256:'93f9370defa18d59267486dbe9082913ef7ed72be50395130559ec8985e70199',
  }],
  ['apps/mobile/android/build-logic/src/test/java/com/cove/instrumentation/ScreenSharingVisitorTest.java', {
    baseSha256:'3b024cec405bd71926bb9445b0ed0b7b048e1d1b5f8b2a396cf6e72bd8a8a23c',
    sha256:'b95a9d0cfc57873673232cade6bc415800b539bb1cd498e96e3858b7468aed17',
  }],
]);
const mobileScreenPlaybackAllowlist = new Map([
  ['apps/mobile/android/app/src/main/java/com/oney/WebRTCModule/CoveScreenModule.java', {
    baseSha256:'3ab335a531c53aca3abd1a8d81d63d38c0e4589568d9ad57e8896d35cf68be84',
    sha256:'824ffec1652abd6743783b194b1c1d0d86ca729dd1fc7505b97676a9322e25ff',
  }],
  ['apps/mobile/android/build-logic/src/main/java/com/cove/instrumentation/ScreenSharingVisitorFactory.java', {
    baseSha256:'a461ccf7e660375e50fdc33a6df10d99b53f59b88c130ff9544fb75c15a69645',
    sha256:'ee911fff29d1e0d3e34df3bc38f3feedfc015a637d5776e09d7eb03bd84624ff',
  }],
]);
const crossDeviceReleaseAllowlist = new Map([
  ['apps/desktop/electron/remote-input-helper.cs', {
    baseSha256:'cf9283a6466a0ed9a2dda71b815cad1dd519abf0dffc3cbda8c1e9666d532cec',
    sha256:'69097e8b781967f73186197ab9b67c31b3d128dff6f20e19252a9635c2942e2d',
  }],
  ['apps/mobile/android/app/src/main/java/com/covemobile/CoveNativePackage.kt', {
    baseSha256:'1a848f79ab8f2116258dd326194a6757fe0ee87d0486af33840a7d4a3888b8c5',
    sha256:'fc251d47c7875bf20591cba0c4006f167bad45ad187b385f41bef5a77e60c805',
  }],
  ['apps/mobile/android/app/src/main/java/com/covemobile/MainActivity.kt', {
    baseSha256:'77c11567a910a58e6efb226683d736f8c8807fd775dcddff0fa156b14bc5582a',
    sha256:'cc4abf00222d3a29341f2cd8eec2b113c7b71bbf43b1711e9652f3f57bf05b40',
  }],
  ['apps/mobile/android/app/src/main/java/com/oney/WebRTCModule/CoveScreenModule.java', {
    baseSha256:'824ffec1652abd6743783b194b1c1d0d86ca729dd1fc7505b97676a9322e25ff',
    sha256:'54a6bdea41527b08fa3bf0f6cd0136d673a59ee38a857c9fea9f710f98860d7a',
  }],
  ['apps/mobile/android/app/src/main/java/com/oney/WebRTCModule/CoveScreenRuntime.java', {
    baseSha256:'569412acf7d25c076e9792905285561ed05c76860fec51d3199e678530ee5f17',
    sha256:'9543ec5b8c6b702cf0311353ef6ec9bb45a2fa8ad3e8312c061b5ad5ef4e623d',
  }],
]);
function applyNativeOverrides(evidence, overrides, baseCommit, allowlist) {
  assert.equal(evidence?.baseCommit,baseCommit);
  assert.ok(Array.isArray(evidence.modifiedOriginal));
  assert.equal(evidence.modifiedOriginal.length,allowlist.size);
  for (const entry of evidence.modifiedOriginal) {
    const accepted=allowlist.get(entry.path);
    assert.ok(accepted,'unreviewed native exception: '+entry.path);
    assert.equal(overrides.get(entry.path),accepted.baseSha256,'previous reviewed hash changed: '+entry.path);
    for (const key of ['baseSha256','sha256']) assert.equal(entry[key],accepted[key],key+': '+entry.path);
    assert.ok(typeof entry.reason==='string'&&entry.reason.trim());
    overrides.set(entry.path,entry.sha256);
  }
}
function files(dir){return fs.readdirSync(dir,{withFileTypes:true}).flatMap(entry=>entry.isDirectory()?files(path.join(dir,entry.name)):[path.join(dir,entry.name)]);}
function inventory(text){
  const source=ts.createSourceFile('source.ts',text,ts.ScriptTarget.Latest,true);
  const options={noLib:true,noResolve:true};
  const host=ts.createCompilerHost(options);
  host.getSourceFile=file=>file==='source.ts'?source:undefined;
  host.readFile=file=>file==='source.ts'?text:undefined;
  host.fileExists=file=>file==='source.ts';
  const checker=ts.createProgram(['source.ts'],options,host).getTypeChecker();
  const events=[], routes=[];
  // Room-scoped registration forwards its first parameter to socket.on. Resolve
  // only a declaration in the call's lexical scope, so unrelated helper calls
  // and strings cannot count as preserved socket registrations.
  const registrars=new Set();
  function socketOn(node){
    return ts.isCallExpression(node)&&ts.isPropertyAccessExpression(node.expression)
      &&node.expression.name.text==='on'
      &&(node.expression.expression.getText(source)==='socket'||node.expression.expression.getText(source).endsWith('.socket'));
  }
  function discover(node){
    if(ts.isVariableDeclaration(node)&&ts.isIdentifier(node.name)&&node.initializer&&ts.isArrowFunction(node.initializer)){
      const fn=node.initializer, parameter=fn.parameters[0]?.name;
      if(parameter&&ts.isIdentifier(parameter)){
        let forwards=false;
        function forwarded(child){
          if(socketOn(child)&&ts.isIdentifier(child.arguments[0])&&checker.getSymbolAtLocation(child.arguments[0])===checker.getSymbolAtLocation(parameter))forwards=true;
          if(child!==fn.body&&ts.isFunctionLike(child))return;
          ts.forEachChild(child,forwarded);
        }
        forwarded(fn.body);
        if(forwards)registrars.add(checker.getSymbolAtLocation(node.name));
      }
    }
    ts.forEachChild(node,discover);
  }
  discover(source);
  function isRegistrarCall(node){
    if(!ts.isIdentifier(node.expression))return false;
    const symbol=checker.getSymbolAtLocation(node.expression);
    return !!symbol&&registrars.has(symbol);
  }
  function visit(node){
    if(ts.isCallExpression(node)&&isRegistrarCall(node)&&node.arguments[0]&&ts.isStringLiteral(node.arguments[0]))events.push(node.arguments[0].text);
    if(ts.isCallExpression(node)&&ts.isPropertyAccessExpression(node.expression)){
      const name=node.expression.name.text, receiver=node.expression.expression.getText(source), arg=node.arguments[0];
      if(arg&&ts.isStringLiteral(arg)){
        if(name==='on'&&(receiver==='socket'||receiver.endsWith('.socket')))events.push(arg.text);
        if(['get','post','put','patch','delete','use'].includes(name)&&arg.text.startsWith('/api/'))routes.push(name+' '+arg.text);
      }
    }
    ts.forEachChild(node,visit);
  }
  visit(source);return {events:events.sort(),routes:routes.sort()};
}
test('all existing server HTTP routes and socket handlers survive migration',()=>{
  const inventories=files(path.join(root,'apps/server/src')).filter(f=>f.endsWith('.ts')).map(f=>inventory(fs.readFileSync(f,'utf8')));
  const migrated={events:inventories.flatMap(value=>value.events),routes:inventories.flatMap(value=>value.routes)};
  for(const kind of ['events','routes'])
    for(const item of contracts.serverSurface[kind])assert.ok(migrated[kind].includes(item),kind+': '+item);
});

test('surface inventory follows scoped socket registration and rejects unrelated literals',()=>{
  const found=inventory(`
    function register(deps) {
      const onRoomEvent=(event, handler)=>{ deps.socket.on(event, handler); };
      onRoomEvent('soundpack:delete', handler);
      {
        const onRoomEvent=(event)=>console.log(event);
        onRoomEvent('shadow:not:registered');
      }
      function parameterShadow(onRoomEvent) { onRoomEvent('parameter:not:registered',handler); }
      function constShadow() { const onRoomEvent=external; onRoomEvent('const:not:registered',handler); }
      function declarationShadow() {
        function onRoomEvent(event) { console.log(event); }
        onRoomEvent('function:not:registered',handler);
      }
    }
    function unrelated() {
      const onRoomEvent=(event)=>console.log(event);
      onRoomEvent('not:registered');
    }
    const label='also:not:registered';
  `);
  assert.deepEqual(found.events,['soundpack:delete']);
});
test('platform-independent packages cannot import apps, React, native or Node adapters',()=>{
  for(const file of files(path.join(root,'packages')).filter(f=>f.includes(path.sep+'src'+path.sep)&&f.endsWith('.ts'))){
    const text=fs.readFileSync(file,'utf8');
    assert.doesNotMatch(text, /(?:from\s*|require\()\s*['"](?:react(?:-native|-dom)?|electron|mediasoup|node:|\.\..*apps\/)/,file);
    assert.doesNotMatch(text,/\b(?:window|document|navigator|localStorage)\./,file);
  }
});
test('applications do not reach into another application or machine-specific source paths',()=>{
  for(const app of ['desktop','server','mobile']){
    const sourceDir=path.join(root,'apps',app,'src');
    for(const file of files(sourceDir).filter(f=>/\.tsx?$/.test(f))){
      const source=ts.createSourceFile(file,fs.readFileSync(file,'utf8'),ts.ScriptTarget.Latest,true);
      function visit(node){
        if(ts.isImportDeclaration(node)||ts.isExportDeclaration(node)){
          const spec=node.moduleSpecifier?.text;
          if(spec?.startsWith('.')){
            const resolved=path.resolve(path.dirname(file),spec);
            for(const other of ['desktop','server','mobile'].filter(name=>name!==app))
              assert.ok(!resolved.startsWith(path.join(root,'apps',other)+path.sep),file+' → '+spec);
          }
          if(spec)assert.doesNotMatch(spec,/^[A-Za-z]:[\\/]/,file);
        }
        ts.forEachChild(node,visit);
      }
      visit(source);
    }
  }
});
test('accepted native capture, DSP and Android code survives relocation',()=>{
  assert.ok(contracts.native.length>40);
  const originalHashes = new Map(contracts.native.map(file=>[file.path,file.sha256]));
  assert.equal(originalHashes.size,contracts.native.length,'duplicate original native baseline entry');
  const evidence = contracts.nativeExtensionEvidence.screenEncoderRelease;
  const integratedOverrides=integratedCandidateOverrides(contracts.nativeExtensionEvidence.integratedCandidates,originalHashes);
  const overrides = new Map([
    ...integratedOverrides,
    ...screenEncoderReleaseOverrides(evidence,originalHashes),
    ...presenceToneReleaseOverrides(contracts.nativeExtensionEvidence.presenceToneRelease,originalHashes),
    ...mobileUpdateCandidateOverrides(contracts.nativeExtensionEvidence.mobileInAppUpdateCandidate,originalHashes),
    ...mobilePreparedSoundpackReleaseOverrides(contracts.nativeExtensionEvidence.mobilePreparedSoundpackRelease,originalHashes,integratedOverrides),
  ]);
  applyNativeOverrides(contracts.nativeExtensionEvidence.mobileViewerUpdate,overrides,
    'ce8bb53dd56df32e9299923285a1136b01aa1f6d',mobileViewerUpdateAllowlist);
  applyNativeOverrides(contracts.nativeExtensionEvidence.mobileAv1Viewer,overrides,
    'da250489c2480019b3994bacf6cd6aad95a3f814',mobileAv1ViewerAllowlist);
  applyNativeOverrides(contracts.nativeExtensionEvidence.mobileScreenPlayback,overrides,
    'da250489c2480019b3994bacf6cd6aad95a3f814',mobileScreenPlaybackAllowlist);
  const remoteInputPath = 'apps/desktop/electron/remote-input-helper.cs';
  const remoteInput = contracts.nativeExtensionEvidence.desktopRemoteInput;
  assert.equal(remoteInput.baseCommit,'6b0b18f65fbc32806e0748da133f24de632c5201');
  assert.equal(remoteInput.path,remoteInputPath);
  assert.equal(remoteInput.baseSha256,'88d1330ffe1985ee4c112ac6246b3bb49f95da71ae07fcfe24c5467625bd088a');
  assert.equal(originalHashes.get(remoteInputPath),remoteInput.baseSha256);
  assert.equal(remoteInput.sha256,'cf9283a6466a0ed9a2dda71b815cad1dd519abf0dffc3cbda8c1e9666d532cec');
  assert.ok(remoteInput.reason.trim());
  assert.ok(!overrides.has(remoteInputPath));
  overrides.set(remoteInputPath,remoteInput.sha256);
  for (const filePath of crossDeviceReleaseAllowlist.keys()) {
    if (!overrides.has(filePath)) overrides.set(filePath,originalHashes.get(filePath));
  }
  applyNativeOverrides(contracts.nativeExtensionEvidence.crossDeviceRelease,overrides,
    '1019b14d2ba6840d05d698d92a2e26a8f90a2964',crossDeviceReleaseAllowlist);
  applyNativeOverrides(contracts.nativeExtensionEvidence.desktopPointerAndHold,overrides,
    '22e2ab4ecf250cf70376ceae5ec2c05426a36c25',new Map([[remoteInputPath, {
      baseSha256:'69097e8b781967f73186197ab9b67c31b3d128dff6f20e19252a9635c2942e2d',
      sha256:'4df72c430f483dadfc24c3fe4a3d24f5aa23d9c0fb7f70610fb8ef4cc2490506',
    }]]));
  applyNativeOverrides(contracts.nativeExtensionEvidence.desktopPinnedCursor,overrides,
    '7d60e4e8a9472834836a0d2cd0d8fc89dd1069ad',new Map([[remoteInputPath, {
      baseSha256:'4df72c430f483dadfc24c3fe4a3d24f5aa23d9c0fb7f70610fb8ef4cc2490506',
      sha256:'d36278fc19f2466b41b3906b031658c58764bbacc83609377c4f8d9e04bb557e',
    }]]));
  applyNativeOverrides(contracts.nativeExtensionEvidence.desktopTouchTiming,overrides,
    '7c30b8c21160de074393aaa6369480b39ecec358',new Map([[remoteInputPath, {
      baseSha256:'d36278fc19f2466b41b3906b031658c58764bbacc83609377c4f8d9e04bb557e',
      sha256:'b5c8a79525913311f8af33f70de0d660bd8aed66ae6f536291626b850ea819d5',
    }]]));
  applyNativeOverrides(contracts.nativeExtensionEvidence.desktopPointerPlayout,overrides,
    '7c30b8c21160de074393aaa6369480b39ecec358',new Map([[remoteInputPath, {
      baseSha256:'b5c8a79525913311f8af33f70de0d660bd8aed66ae6f536291626b850ea819d5',
      sha256:'fa5f2a062ad2dff678c300eb7b11a16481057398cb0ae304e26b75f52d37043f',
    }]]));
  applyNativeOverrides(contracts.nativeExtensionEvidence.desktopPointerBurstRecovery,overrides,
    '7c30b8c21160de074393aaa6369480b39ecec358',new Map([[remoteInputPath, {
      baseSha256:'fa5f2a062ad2dff678c300eb7b11a16481057398cb0ae304e26b75f52d37043f',
      sha256:'b713829de2168853df9bb3466df29c3b643574f42aeb85206d70272708e3182f',
    }]]));
  applyNativeOverrides(contracts.nativeExtensionEvidence.desktopKeyPlayout,overrides,
    'e97ecde9b3dd1ae639291bd3e81c07d4fccb58ac',new Map([[remoteInputPath, {
      baseSha256:'b713829de2168853df9bb3466df29c3b643574f42aeb85206d70272708e3182f',
      sha256:'ff9c2bee3aeeae6c2ee1ddd4a3284e32efb968ea79c219bfc7436f6e53d2ccbc',
    }]]));
  const voiceAdapter = 'apps/desktop/src/features/media/microphone/rnnoiseProcessor.js';
  assert.ok(!overrides.has(voiceAdapter));
  overrides.set(voiceAdapter,originalHashes.get(voiceAdapter));
  applyNativeOverrides(contracts.nativeExtensionEvidence.desktopVoiceWorkletGain,overrides,
    '7c30b8c21160de074393aaa6369480b39ecec358',new Map([[voiceAdapter, {
      baseSha256:'983a1625a8d1cee19127753c71764a374978632398740946ed1af28b59886075',
      sha256:'5bfdd701a2d8a340eaa303b2a1beab6eb74deb8c8329d5956841184185021542',
    }]]));
  const playbackChanges = new Map([
    ['apps/mobile/android/app/src/main/java/com/covemobile/MainApplication.kt', {
      baseSha256:'d0f0ae9594c0d55ff778cd5532d22cc812920d1b8025401f852ab18cd6e40088',
      sha256:'62ec0921b5885a5fb2f1c67cbc5e4fdcc0b703f6a8c31c93630b9c77e95c0bcc',
    }],
    ['apps/mobile/android/app/src/main/java/com/oney/WebRTCModule/CoveScreenModule.java', {
      baseSha256:'54a6bdea41527b08fa3bf0f6cd0136d673a59ee38a857c9fea9f710f98860d7a',
      sha256:'c96a16a914b426e4e680dbf2f812e2c8d4eab9e00b7794a34ca47b14af2c2cee',
    }],
    ['apps/mobile/android/build-logic/src/main/java/com/cove/instrumentation/ScreenSharingVisitorFactory.java', {
      baseSha256:'ee911fff29d1e0d3e34df3bc38f3feedfc015a637d5776e09d7eb03bd84624ff',
      sha256:'966218f8ab9017a17cc2b2590e020060a5589a7765081dbb9a6b38cdb65e2c0c',
    }],
  ]);
  for (const filePath of playbackChanges.keys()) {
    if (!overrides.has(filePath)) overrides.set(filePath,originalHashes.get(filePath));
  }
  applyNativeOverrides(contracts.nativeExtensionEvidence.mobileControlPlayback,overrides,
    '9383a7af53fc655c2192a8b3409c3d677ab52dc7',playbackChanges);
  for(const file of contracts.native){
    const buffer=fs.readFileSync(path.join(root,file.path));
    let content=file.path.endsWith('.wasm')?buffer:buffer.toString('utf8').replace(/\r\n/g,'\n');
    if(file.path==='apps/mobile/android/app/src/main/java/com/covemobile/MainApplication.kt') {
      // Exclude only the independent Metro guard from the reviewed release hash.
      const acceptanceGuard='      useDevSupport = BuildConfig.DEBUG && !BuildConfig.COVE_ACCEPTANCE_BUILD,\n';
      assert.equal(content.split(acceptanceGuard).length,2,'exactly one reviewed offline acceptance guard');
      content=content.replace(acceptanceGuard,'');
    }
    if(file.path==='apps/mobile/android/app/src/main/java/com/covemobile/CoveNativePackage.kt') {
      // Allow the screen publisher registration while checking the existing package against its baseline.
      for(const line of [
        'import com.oney.WebRTCModule.CoveScreenModule\n',
        '      CoveScreenModule(reactContext),\n',
      ]) {
        assert.equal(content.split(line).length,2,'exactly one '+line.trim());
        content=content.replace(line,'');
      }
    }
    if(file.path==='apps/mobile/android/build-logic/src/main/java/com/cove/instrumentation/ScreenSharingVisitorFactory.java') {
      const rotationHook=[
        '        ClassVisitor sharing = new ScreenSharingVisitor(next, target);',
        '        return target.equals(ScreenSharingVisitor.GET_USER_MEDIA) ? new ScreenRotationVisitor(sharing) : sharing;',
      ].join('\n');
      assert.equal(content.split(rotationHook).length,2,'exactly one screen capture rotation hook');
      content=content.replace(rotationHook,'        return new ScreenSharingVisitor(next, target);');
    }
    const sha=crypto.createHash('sha256').update(content).digest('hex');
    assert.equal(sha,overrides.get(file.path) ?? file.sha256,file.path);
  }
});
test('native release exceptions reject duplicates and files outside the reviewed allowlist',()=>{
  const evidence=contracts.nativeExtensionEvidence.screenEncoderRelease;
  const originalHashes=new Map(contracts.native.map(file=>[file.path,file.sha256]));
  assert.throws(()=>screenEncoderReleaseOverrides({...evidence,
    modifiedOriginal:[...evidence.modifiedOriginal,evidence.modifiedOriginal[0]]},originalHashes),/duplicate native exception/);
  assert.throws(()=>screenEncoderReleaseOverrides({...evidence,
    modifiedOriginal:[{...evidence.modifiedOriginal[0],path:'apps/mobile/android/app/src/main/java/com/covemobile/CoveNativeModule.kt'},...evidence.modifiedOriginal.slice(1)]},originalHashes),/outside the screen encoder allowlist/);
  const first=evidence.modifiedOriginal[0];
  assert.throws(()=>screenEncoderReleaseOverrides({...evidence,
    modifiedOriginal:[{...first,baseSha256:first.sha256},...evidence.modifiedOriginal.slice(1)]},originalHashes),/does not preserve its original hash/);
});
test('presence tone exception rejects duplicates, other files and unreviewed hashes',()=>{
  const evidence=contracts.nativeExtensionEvidence.presenceToneRelease;
  const originalHashes=new Map(contracts.native.map(file=>[file.path,file.sha256]));
  const first=evidence.modifiedOriginal[0];
  assert.throws(()=>presenceToneReleaseOverrides({...evidence,
    modifiedOriginal:[first,first]},originalHashes),/duplicate presence tone exception/);
  assert.throws(()=>presenceToneReleaseOverrides({...evidence,
    modifiedOriginal:[{...first,path:'apps/mobile/android/app/src/main/java/com/covemobile/ServerCertificateNetwork.kt'}]},originalHashes),/outside the reviewed allowlist/);
  assert.throws(()=>presenceToneReleaseOverrides({...evidence,
    modifiedOriginal:[{...first,sha256:first.baseSha256}]},originalHashes),/sha256:/);
  assert.throws(()=>presenceToneReleaseOverrides({...evidence,
    modifiedOriginal:[{...first,baseSha256:first.sha256}]},originalHashes),/baseSha256:/);
});
test('mobile updater exceptions preserve the original hashes and reject unreviewed paths',()=>{
  const evidence=contracts.nativeExtensionEvidence.mobileInAppUpdateCandidate;
  const originalHashes=new Map(contracts.native.map(file=>[file.path,file.sha256]));
  const first=evidence.modifiedOriginal[0];
  assert.throws(()=>mobileUpdateCandidateOverrides({...evidence,
    modifiedOriginal:[first,first]},originalHashes),/duplicate mobile updater exception/);
  assert.throws(()=>mobileUpdateCandidateOverrides({...evidence,
    modifiedOriginal:[{...first,path:'apps/mobile/android/app/src/main/java/com/covemobile/CoveNativeModule.kt'}]},originalHashes),/outside the reviewed allowlist/);
  assert.throws(()=>mobileUpdateCandidateOverrides({...evidence,
    modifiedOriginal:[{...first,sha256:first.baseSha256},evidence.modifiedOriginal[1]]},originalHashes),/sha256:/);
  assert.throws(()=>mobileUpdateCandidateOverrides({...evidence,
    modifiedOriginal:[{...first,baseSha256:first.sha256},evidence.modifiedOriginal[1]]},originalHashes),/baseSha256:/);
});
test('published prepared soundpack exception preserves the reviewed hash chain',()=>{
  const evidence=contracts.nativeExtensionEvidence.mobilePreparedSoundpackRelease;
  const originalHashes=new Map(contracts.native.map(file=>[file.path,file.sha256]));
  const previousOverrides=integratedCandidateOverrides(contracts.nativeExtensionEvidence.integratedCandidates,originalHashes);
  const first=evidence.modifiedOriginal[0];
  assert.throws(()=>mobilePreparedSoundpackReleaseOverrides({...evidence,
    modifiedOriginal:[first,first]},originalHashes,previousOverrides),/duplicate prepared soundpack exception/);
  assert.throws(()=>mobilePreparedSoundpackReleaseOverrides({...evidence,
    modifiedOriginal:[{...first,path:'apps/mobile/android/app/src/main/java/com/covemobile/CoveNativeModule.kt'}]},originalHashes,previousOverrides),/outside the reviewed allowlist/);
  for(const key of ['originalSha256','baseSha256','sha256'])
    assert.throws(()=>mobilePreparedSoundpackReleaseOverrides({...evidence,
      modifiedOriginal:[{...first,[key]:'0'.repeat(64)}]},originalHashes,previousOverrides),new RegExp(key+':'));
  assert.throws(()=>mobilePreparedSoundpackReleaseOverrides({...evidence,releaseCommit:'0'.repeat(40)},originalHashes,previousOverrides));
  assert.throws(()=>mobilePreparedSoundpackReleaseOverrides(evidence,originalHashes,new Map()),/previous reviewed hash changed/);
});
test('release identities match packages and both mobile feeds remain consistent',()=>{
  const {COVE_RELEASE_VERSION,CLIENT_RELEASE_VERSIONS,compareSemanticVersions}=require('../packages/contracts/dist');
  for(const [file,version] of [['package.json',COVE_RELEASE_VERSION],['apps/desktop/package.json',CLIENT_RELEASE_VERSIONS.desktop],['apps/server/package.json',COVE_RELEASE_VERSION],['apps/mobile/package.json',CLIENT_RELEASE_VERSIONS.mobile]])
    assert.equal(require(path.join(root,file)).version,version,file);
  assert.equal(read('mobile/update.json'),read('apps/mobile/update.json'));
  const feed=JSON.parse(read('mobile/update.json'));
  assert.equal(feed.schemaVersion,1);assert.equal(feed.platform,'android');
  assert.equal(feed.release.packageName,'com.cove.mobile');
  const precedence=compareSemanticVersions(feed.release.versionName,CLIENT_RELEASE_VERSIONS.mobile);
  assert.ok(precedence!==null&&precedence<=0,'feed must describe a built current or previously published APK');
  const gradle=fs.readFileSync(path.join(root,'apps/mobile/android/app/build.gradle'),'utf8');
  assert.equal(gradle.match(/versionName "([^"]+)"/)?.[1],CLIENT_RELEASE_VERSIONS.mobile);
  const gradleCode=Number(gradle.match(/versionCode (\d+)/)?.[1]);
  assert.ok(Number.isSafeInteger(gradleCode)&&gradleCode>0);
  assert.ok(Number.isSafeInteger(feed.release.versionCode)&&feed.release.versionCode>0);
  if(precedence===0) assert.equal(feed.release.versionCode,gradleCode);
  else assert.ok(feed.release.versionCode<gradleCode,'a staged Android release must increment versionCode before publishing its feed');
});
test('third-party dependencies retain the accepted snapshot versions',()=>{
  const current=require('../package-lock.json');
  for(const [key,version] of Object.entries(contracts.dependencyVersions))assert.equal(current.packages[key]?.version,version,key);
});
test('formal desktop identity and launch defaults remain Cove settings',()=>{
  const desktop=require('../apps/desktop/package.json');
  assert.equal(desktop.build.appId,'com.cove.app');
  assert.equal(desktop.build.productName,'Cove');
  assert.match(read('apps/desktop/src/app/App.tsx'),/VITE_COVE_DEFAULT_SERVER \|\| import\.meta\.env\.VITE_SERVER_URL/);
  const pkg=require('../package.json');
  assert.equal(pkg.scripts.dev,'npm run build:packages && node tooling/dev.cjs');
  assert.ok(!Object.keys(pkg.scripts).some(key=>key.startsWith('network:')||key.startsWith('dev:network')));
});
