import assert from 'node:assert/strict';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {installedPeers,packPeers} from '../../src/registry/cohort.mjs';
import {rebuildApproved} from '../../src/registry/npm-install.mjs';
import {loadCohort} from '../../src/runtime/cohort.mjs';

test('host peer selection admits new and resource-only packages without treating private libraries as singletons',async t=>{
  const root=await mkdtemp(join(tmpdir(),'rsi-installed-peers-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  for(const name of ['@deepseek-ai/cordis','@deepseek-ai/new-resources','react','private-library']) {
    const directory=join(root,'node_modules',name);await mkdir(directory,{recursive:true});
    await writeFile(join(directory,'package.json'),JSON.stringify({name,version:'9.1.0',files:['data.json']}));
    await writeFile(join(directory,'data.json'),'{}');
  }
  await writeFile(join(root,'node_modules/@deepseek-ai/.rsi-namespace-pin'),'');
  const peers=await installedPeers(root);
  assert.deepEqual([...peers].sort(),['@deepseek-ai/cordis','@deepseek-ai/new-resources','react']);
});

test('packPeers emits relative peer archive specifiers so identical standalone imports stay path-independent',async t=>{
  const a=await mkdtemp(join(tmpdir(),'rsi-cohort-root-a-'));
  const b=await mkdtemp(join(tmpdir(),'rsi-cohort-root-b-'));
  t.after(()=>Promise.all([rm(a,{recursive:true,force:true}),rm(b,{recursive:true,force:true})]));
  for(const dir of [a,b]) {
    await mkdir(join(dir,'node_modules/@deepseek-ai/cordis'),{recursive:true});
    await writeFile(join(dir,'node_modules/@deepseek-ai/cordis/package.json'),'{"name":"@deepseek-ai/cordis","version":"1.0.0"}');
    await mkdir(join(dir,'archives'),{recursive:true});
  }
  const fakeTar={async c(opts){await writeFile(opts.file,'archive-bytes');}};
  const depsA=await packPeers(a,['@deepseek-ai/cordis'],join(a,'archives'),fakeTar,AbortSignal.timeout(5000));
  const depsB=await packPeers(b,['@deepseek-ai/cordis'],join(b,'archives'),fakeTar,AbortSignal.timeout(5000));
  assert.deepEqual(depsA,depsB);
  assert.match(depsA['@deepseek-ai/cordis'],/^file:\.\.\/archives\/[0-9a-f]{64}\.tgz$/);
});

test('loadCohort resolves ESM-only and dual-export plugin entries under ESM conditions',async t=>{
  const root=await mkdtemp(join(tmpdir(),'rsi-esm-cohort-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(join(root,'package.json'),'{"name":"cohort","private":true}');
  const esmDir=join(root,'node_modules','esm-only-plugin');
  await mkdir(esmDir,{recursive:true});
  await writeFile(join(esmDir,'package.json'),JSON.stringify({
    name:'esm-only-plugin',version:'1.0.0',type:'module',exports:{'.':{import:'./entry.mjs'}},
  }));
  await writeFile(join(esmDir,'entry.mjs'),'export default { name: "esm-only" };\n');

  const dualDir=join(root,'node_modules','dual-plugin');
  await mkdir(dualDir,{recursive:true});
  await writeFile(join(dualDir,'package.json'),JSON.stringify({
    name:'dual-plugin',version:'1.0.0',exports:{'.':{import:'./esm.mjs',require:'./cjs.cjs'}},
  }));
  await writeFile(join(dualDir,'esm.mjs'),'export const runtime = "esm";\n');
  await writeFile(join(dualDir,'cjs.cjs'),'module.exports = { runtime: "cjs" };\n');

  const cohort=await loadCohort(root);
  assert.equal(cohort.entry('esm-only-plugin'),join(esmDir,'entry.mjs'));
  assert.equal(cohort.entry('dual-plugin'),join(dualDir,'esm.mjs'));
  assert.equal((await cohort.import('dual-plugin')).runtime,'esm');
});

test('rebuildApproved rejects an npm child terminated by signal instead of treating null exit code as success',async t=>{
  const root=await mkdtemp(join(tmpdir(),'rsi-signal-npm-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const npmRoot=join(root,'fake-npm'),stage=join(root,'stage'),work=join(root,'work');
  await mkdir(join(npmRoot,'bin'),{recursive:true});
  await mkdir(join(stage,'node_modules','native-addon'),{recursive:true});
  await mkdir(work,{recursive:true});
  await writeFile(join(npmRoot,'bin','npm-cli.js'),'process.kill(process.pid, "SIGTERM"); setTimeout(() => {}, 1000);\n');
  await assert.rejects(
    rebuildApproved(npmRoot,stage,work,[{name:'native-addon',version:'1.0.0',location:'node_modules/native-addon',item:{}}],
      {'native-addon@1.0.0':true},AbortSignal.timeout(10000)),
    process.platform==='win32'?/npm import failed \(1\)/:/npm import failed \(SIGTERM\)/,
  );
});
