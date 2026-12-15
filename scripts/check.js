/** Checagem rápida sem dependências: sintaxe de todo .js da extensão e o JSON do package.json. */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.join(__dirname, '..');

function jsFiles(dir) {
  return fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((entry) => {
    const relative = path.join(dir, entry.name);
    if (entry.isDirectory()) return jsFiles(relative);
    return entry.name.endsWith('.js') ? [relative] : [];
  });
}

const files = ['extension.js', ...jsFiles('lib'), ...jsFiles('media')];
const failures = [];

for (const file of files) {
  try {
    execFileSync(process.execPath, ['--check', path.join(root, file)], { stdio: 'pipe' });
  } catch (error) {
    failures.push(`${file}\n${String(error.stderr).trim()}`);
  }
}

let pkg;
try {
  pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
} catch (error) {
  failures.push(`package.json não é JSON válido: ${error.message}`);
}

if (pkg) {
  for (const field of ['name', 'publisher', 'version', 'main', 'engines']) {
    if (!pkg[field]) failures.push(`package.json sem o campo ${field}`);
  }
  if (pkg.main && !fs.existsSync(path.join(root, pkg.main))) failures.push(`package.json aponta main para ${pkg.main}, que não existe`);
  const commands = new Set((pkg.contributes?.commands ?? []).map((one) => one.command));
  const menus = Object.values(pkg.contributes?.menus ?? {}).flat();
  for (const item of menus) {
    if (item.command && !commands.has(item.command)) failures.push(`menu usa o comando ${item.command}, que não está em contributes.commands`);
  }
}

if (failures.length) {
  console.error(`✖ ${failures.length} problema(s):\n\n${failures.join('\n\n')}`);
  process.exit(1);
}
console.log(`✔ ${files.length} arquivos .js com sintaxe válida e package.json ok`);
