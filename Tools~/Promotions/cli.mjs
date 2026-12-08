import { readFileSync } from 'node:fs';
import { Promotions } from './promotions.mjs';
const p = new Promotions(process.env.PROMOTION_DB || 'promotions.sqlite',process.env.PROMOTION_HASH_KEY);
try {
  const [command,...args] = process.argv.slice(2);
  switch(command) {
    case 'import': p.configure(JSON.parse(readFileSync(args[0],'utf8'))); console.log('Campaign imported'); break;
    case 'codes': console.log('Imported',p.importCodes(args[0],args[1],readFileSync(args[2],'utf8').split(/\r?\n/)),'codes'); break;
    case 'disable': p.setEnabled(args[0],false); console.log('Campaign disabled'); break;
    case 'enable': p.setEnabled(args[0],true); console.log('Campaign enabled'); break;
    case 'report': console.log(JSON.stringify(p.report(),null,2)); break;
    default: throw new Error('Commands: import campaign.json | codes campaign-id apple|google codes.txt | enable id | disable id | report');
  }
} finally { p.close(); }
