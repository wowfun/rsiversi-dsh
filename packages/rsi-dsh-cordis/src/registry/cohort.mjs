import {readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {createHash} from 'node:crypto';

/** PackageStore owns this installed tree. Select service identities from it,
 * including resource-only packages, without resolving executable entry points. */
export async function installedPeers(root) {
  const names=(await readdir(join(root,'node_modules/@deepseek-ai')))
    .filter(name=>!name.startsWith('.')).sort().map(name=>'@deepseek-ai/'+name);
  const top=new Set(await readdir(join(root,'node_modules')));
  names.push(...['react','react-dom','zod'].filter(name=>top.has(name)));
  return new Set(names);
}

/** Archive specifications are relative to the import root (a sibling of
 * `archives`), so identical inputs produce identical manifests and locks. */
export async function packPeers(root,peers,archive,tar,signal) {
  const dependencies={};
  for(const name of peers) {
    signal.throwIfAborted();
    const file=createHash('sha256').update(name).digest('hex')+'.tgz';
    await tar.c({gzip:true,file:join(archive,file),cwd:join(root,'node_modules',name),prefix:'package',
      filter:path=>!path.split(/[\\/]/).includes('.rsi-namespace-pin')},['.']);
    dependencies[name]='file:../archives/'+file;
  }
  return dependencies;
}
