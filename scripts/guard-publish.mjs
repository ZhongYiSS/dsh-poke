// 干什么：发布前守卫——扫整个仓库里有没有本机痕迹（私人称呼、绝对路径、QQ 号、token、备份文件）
// 什么时候用：每次 commit / npm publish 前，`npm run guard`；也可以挂进 CI
// 什么时候别用：别拿它当唯一保证——它只查字面，查不出逻辑里泄露的数据
// 常见坑：① 它扫 docs/ 和 test/，测试里的假路径要用 /tmp/xxx 或 C:/somewhere 这种明显假的
//          ② 匹配表加了新词，记得同时更新 README 的「发布前检查」那段
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

/** 要扫的扩展名 */
const EXT = new Set(['.js', '.mjs', '.cjs', '.ts', '.json', '.yml', '.yaml', '.md', '.txt', '.html', '.css']);
/** 不扫的目录 / 文件 */
const SKIP_DIR = new Set(['node_modules', '.git', 'dist', 'coverage']);
const SKIP_FILE = /\.(bak|before-clean|log|png|jpg|jpeg|webp|gif|zip|tgz|tar|gz)$/i;

/** 命中就是红：{re, why} */
const RULES = [
  { re: /哥哥|本鱼|钟汐儿|蓝色大肥鱼|摸鱼群/, why: '私人称呼 / 群名' },
  { re: /hb109|1094335744|[1-9]\d{7,11}(?=\s|$|["'\s])/, why: '可能是 QQ 号 / 用户目录' },
  { re: /[A-Za-z]:[\\/](Users|AI|Abb)[\\/]/, why: '本机绝对路径' },
  { re: /m[0-9]{4,5}\b/, why: '会话消息编号（外部无意义）' },
  { re: /intern-ai|apigoto|duanyang/i, why: '本机内部网关' },
  { re: /(?:ghp_|gho_|sk-|Bearer\s+[A-Za-z0-9._-]{20,})/, why: '疑似 token' },
  { re: /\.bak-20\d{6}|before-clean/, why: '备份文件被引用了' },
];

const bad = [];
let scanned = 0;

function walk(dir) {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIR.has(name)) continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) { walk(p); continue; }
    if (SKIP_FILE.test(name)) continue;
    const ext = name.slice(name.lastIndexOf('.')).toLowerCase();
    if (!EXT.has(ext)) continue;
    if (relative(root, p).replace(/\\/g, '/') === 'scripts/guard-publish.mjs') continue; // 规则文件自己含关键词
    scanned += 1;
    const lines = readFileSync(p, 'utf8').split(/\r?\n/);
    lines.forEach((line, i) => {
      for (const r of RULES) {
        if (r.re.test(line)) bad.push({ where: relative(root, p), line: i + 1, why: r.why, text: line.trim().slice(0, 100) });
      }
    });
  }
}

walk(root);

if (bad.length === 0) {
  console.log(`guard-publish：扫了 ${scanned} 个文件，没有本机痕迹 ✓`);
  process.exit(0);
}
console.error(`guard-publish：扫了 ${scanned} 个文件，命中 ${bad.length} 处：`);
for (const b of bad) console.error(`  ${b.where}:${b.line}  [${b.why}]  ${b.text}`);
process.exit(1);
