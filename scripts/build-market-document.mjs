import {mkdir,mkdtemp,readFile,rename,rm,writeFile} from 'node:fs/promises';
import {resolve,dirname,join} from 'node:path';
import {spawnSync} from 'node:child_process';

// The authenticated destination serves the original DSH document and its assets.
export async function buildMarketDocument(base,out,rsi) {
  const receipt=JSON.parse(await readFile(join(base,'rsi-build.json'),'utf8'));
  const temporary=await mkdtemp(join(dirname(out),'.rsi-document-'));
  const staged=join(temporary,'document');
  try {
    await mkdir(staged);
    await writeDocument(base,staged,temporary,rsi,receipt);
    await rename(staged,out);
  } finally {
    await rm(temporary,{recursive:true,force:true});
  }
}

async function writeDocument(base,out,temporary,rsi,receipt) {
  const webRoot=join(rsi,'apps/web');
  const files=['index.html','launcher.css','app.js','logo.svg'];
  try {
    for(const name of files) {
      const bytes=await readFile(join(base,name)).catch(()=>readFile(join(webRoot,name)));
      await writeFile(join(out,name),bytes);
    }
  } catch(cause) {
    throw new Error('Market document pairing failed',{cause});
  }
  const descriptor=join(temporary,'assets.json');
  await writeFile(descriptor,JSON.stringify({files,trusted_inline_styles:false}));
  const check=spawnSync('cargo',['run','--locked','-q','-p','rsi-web-assets','--example','check_bundle','--',out,'--write-pairing',
    receipt.family_sha256,JSON.stringify(receipt.desktop_bridge),'--application-document',descriptor],{cwd:rsi,stdio:'inherit',windowsHide:true});
  if(check.status!==0) throw new Error('Market document pairing failed');
}
if(import.meta.main) await buildMarketDocument(...process.argv.slice(2).map(path=>resolve(path)));
