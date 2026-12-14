import {createServer} from 'node:http';
import {mkdir, readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {loadEnvFile} from 'node:process';
import {isIP} from 'node:net';

const project = fileURLToPath(new URL('../',import.meta.url));
try {
  loadEnvFile(resolve(project,'.env'));
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
const dataDirectory = resolve(process.env.CONTAS_DATA_DIR || resolve(project,'.local'));
const portValue = process.env.PORT ?? '8787';
const port = Number(portValue);
if (!/^\d+$/.test(portValue) || !Number.isInteger(port) || port<1 || port>65535) throw new Error('PORT deve ser uma porta entre 1 e 65535.');
const host = process.env.HOST ?? '127.0.0.1';
function validHostname(value) {
  return value.length<=253 && value.split('.').every(label=>/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label));
}
if (!isIP(host) && !validHostname(host)) throw new Error('HOST deve ser um IP ou nome de host válido, sem protocolo ou porta.');
const allowedHosts = (process.env.ALLOWED_HOSTS ?? `localhost:${port},127.0.0.1:${port}`).split(',').map(value=>value.trim());
for (const value of allowedHosts) {
  const match = /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::([0-9]+))?$/i.exec(value);
  const hostname = match?.[1];
  const validAddress = hostname?.startsWith('[') ? isIP(hostname.slice(1,-1))===6 : hostname && (isIP(hostname) || validHostname(hostname));
  if (!match || !validAddress || (match[2]!==undefined && (Number(match[2])<1 || Number(match[2])>65535))) {
    throw new Error('ALLOWED_HOSTS deve conter endereços válidos separados por vírgula, sem protocolo ou caminho (ex.: localhost:8787,192.168.2.33:8787).');
  }
}
await import('../worker/build.mjs');
const {default:worker} = await import('../dist/server/index.js');
await mkdir(dataDirectory,{recursive:true});
const database = new DatabaseSync(resolve(dataDirectory,'contas.sqlite'));
const schema = await readFile(new URL('../drizzle/0000_contas.sql',import.meta.url),'utf8');
database.exec(schema.replace('CREATE TABLE contas_state','CREATE TABLE IF NOT EXISTS contas_state'));

const env = {
  DB: {
    prepare(sql) {
      return {
        first:async()=>database.prepare(sql).get() ?? null,
        bind(...args) {
          return {run:async()=>({meta:{changes:Number(database.prepare(sql).run(...args).changes)}})};
        },
      };
    },
  },
};

// Identidade única compartilhada por todos os clientes deste servidor.
const localUser = 'local-user';
const server = createServer(async(request,response)=>{
  try {
    const host = request.headers.host;
    if (!allowedHosts.includes(host)) {
      response.writeHead(403);
      response.end('Endereço não permitido em ALLOWED_HOSTS.');
      return;
    }
    const chunks = [];
    let length = 0;
    for await (const chunk of request) {
      length += chunk.length;
      if (length>1_500_000) {
        response.writeHead(413,{'Content-Type':'application/json'});
        response.end(JSON.stringify({error:'Os dados excedem o tamanho máximo.'}));
        return;
      }
      chunks.push(chunk);
    }
    const headers = new Headers();
    for (const [name,value] of Object.entries(request.headers)) {
      if (value!==undefined) headers.set(name,Array.isArray(value)?value.join(','):value);
    }
    headers.set('oai-authenticated-user-id',localUser);
    const result = await worker.fetch(new Request(`http://${host}${request.url}`,{
      method:request.method,headers,body:chunks.length?Buffer.concat(chunks):undefined,
    }),env);
    response.writeHead(result.status,Object.fromEntries(result.headers));
    response.end(Buffer.from(await result.arrayBuffer()));
  } catch (error) {
    console.error(error.message);
    if (!response.headersSent) response.writeHead(500,{'Content-Type':'application/json'});
    response.end(JSON.stringify({error:'Não foi possível processar a solicitação.'}));
  }
});
server.listen(port,host,()=>console.log(`Contas em Dia escutando em http://${isIP(host)===6?`[${host}]`:host}:${port}`));
function stop() {
  server.close(()=>{
    database.close();
    process.exit(0);
  });
}
process.once('SIGINT',stop);
process.once('SIGTERM',stop);
