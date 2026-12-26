const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const Database = require('better-sqlite3');
const { DATA_DIR, ensureDir } = require('./utils');
const { getDb, getSetting, closeDb } = require('./db');
const { resetCachedKey } = require('./cryptoUtils');

function getActivePaths() {
  const dbPath = process.env.NVR_DB_PATH
    ? path.resolve(process.env.NVR_DB_PATH)
    : path.join(DATA_DIR, 'nvr.db');
  const dataDir = path.dirname(dbPath);
  const keyPath = process.env.NVR_KEY_PATH
    ? path.resolve(process.env.NVR_KEY_PATH)
    : path.join(dataDir, '.netvigia-key');
  const facesDir = path.join(dataDir, 'faces');
  const defaultSnapshotsDir = path.join(dataDir, 'snapshots');
  return { dbPath, dataDir, keyPath, facesDir, defaultSnapshotsDir };
}

function copyDirRecursive(src, dst) {
  if (!src || !fs.existsSync(src)) return 0;
  ensureDir(dst);
  let copied = 0;
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const dstPath = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      copied += copyDirRecursive(srcPath, dstPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
      copied += 1;
    }
  }
  return copied;
}

function runPowershellZip(script, envVars, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      {
        env: { ...process.env, ...envVars },
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
      },
      (err, _stdout, stderr) => {
        if (err) {
          return reject(new Error(String(stderr || err.message || 'Falha ao processar arquivo ZIP.').trim()));
        }
        resolve();
      }
    );
  });
}

async function createZipFromDir(sourceDir, zipPath) {
  if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath);
  if (process.platform === 'win32') {
    const script =
      'Add-Type -AssemblyName System.IO.Compression.FileSystem; ' +
      '[System.IO.Compression.ZipFile]::CreateFromDirectory($env:NV_ZIP_SRC, $env:NV_ZIP_DST, [System.IO.Compression.CompressionLevel]::Optimal, $false)';
    await runPowershellZip(script, { NV_ZIP_SRC: sourceDir, NV_ZIP_DST: zipPath });
    return;
  }
  await new Promise((resolve, reject) => {
    execFile('zip', ['-r', '-q', zipPath, '.'], { cwd: sourceDir }, (err) => {
      if (err) return reject(err);
      resolve();
    });
  });
}

async function extractZipToDir(zipPath, destDir) {
  ensureDir(destDir);
  if (process.platform === 'win32') {
    const script =
      'Add-Type -AssemblyName System.IO.Compression.FileSystem; ' +
      '[System.IO.Compression.ZipFile]::ExtractToDirectory($env:NV_ZIP_SRC, $env:NV_ZIP_DST)';
    await runPowershellZip(script, { NV_ZIP_SRC: zipPath, NV_ZIP_DST: destDir });
    return;
  }
  await new Promise((resolve, reject) => {
    execFile('unzip', ['-q', '-o', zipPath, '-d', destDir], (err) => {
      if (err) return reject(err);
      resolve();
    });
  });
}

function sqlStringLiteral(val) {
  return `'${String(val).replace(/'/g, "''")}'`;
}

async function exportBackup({ includeSnapshots = false } = {}) {
  const { dataDir, keyPath, facesDir, defaultSnapshotsDir } = getActivePaths();
  const conn = getDb();
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const token = crypto.randomBytes(4).toString('hex');
  const workDir = ensureDir(path.join(os.tmpdir(), `netvigia-backup-exp-${Date.now()}-${token}`));
  const stagingDir = ensureDir(path.join(workDir, 'payload'));
  const zipName = `netvigia-backup-${stamp}.zip`;
  const zipPath = path.join(workDir, zipName);

  try {
    const stagedDbPath = path.join(stagingDir, 'nvr.db');
    conn.exec(`VACUUM INTO ${sqlStringLiteral(stagedDbPath)}`);

    let hasKey = false;
    if (fs.existsSync(keyPath)) {
      fs.copyFileSync(keyPath, path.join(stagingDir, '.netvigia-key'));
      hasKey = true;
    }

    const faceFilesCount = fs.existsSync(facesDir)
      ? copyDirRecursive(facesDir, path.join(stagingDir, 'faces'))
      : 0;

    let snapshotFilesCount = 0;
    const snapshotsDir = getSetting('snapshots_dir', defaultSnapshotsDir) || defaultSnapshotsDir;
    if (includeSnapshots && snapshotsDir && fs.existsSync(snapshotsDir)) {
      snapshotFilesCount = copyDirRecursive(snapshotsDir, path.join(stagingDir, 'snapshots'));
    }

    const counts = {
      cameras: conn.prepare('SELECT COUNT(*) AS c FROM cameras').get().c,
      users: conn.prepare('SELECT COUNT(*) AS c FROM users').get().c,
      authorizedFaces: conn.prepare('SELECT COUNT(*) AS c FROM authorized_faces').get().c,
      recordings: conn.prepare('SELECT COUNT(*) AS c FROM recordings').get().c,
      faceFiles: faceFilesCount,
      snapshotFiles: snapshotFilesCount,
    };

    const manifest = {
      app: 'NetVigia NVR',
      formatVersion: 1,
      createdAt: new Date().toISOString(),
      sourceDataDir: dataDir,
      recordingsDir: getSetting('recordings_dir', path.join(dataDir, 'recordings')),
      includeSnapshots: Boolean(includeSnapshots),
      hasKey,
      counts,
    };
    fs.writeFileSync(path.join(stagingDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');

    await createZipFromDir(stagingDir, zipPath);
    const stat = fs.statSync(zipPath);

    return {
      zipPath,
      fileName: zipName,
      sizeBytes: stat.size,
      manifest,
      cleanup: () => {
        try {
          fs.rmSync(workDir, { recursive: true, force: true });
        } catch {}
      },
    };
  } catch (err) {
    try {
      fs.rmSync(workDir, { recursive: true, force: true });
    } catch {}
    throw err;
  }
}

function locateExtractedRoot(extractDir) {
  if (fs.existsSync(path.join(extractDir, 'nvr.db'))) {
    return extractDir;
  }
  const entries = fs.readdirSync(extractDir, { withFileTypes: true }).filter((e) => e.isDirectory());
  if (entries.length === 1) {
    const nested = path.join(extractDir, entries[0].name);
    if (fs.existsSync(path.join(nested, 'nvr.db'))) {
      return nested;
    }
  }
  throw new Error('Arquivo ZIP inválido: banco de dados nvr.db não encontrado no backup.');
}

function validateCandidateDb(dbFile) {
  const testDb = new Database(dbFile, { readonly: true });
  try {
    const integrity = testDb.pragma('integrity_check', { simple: true });
    if (String(integrity).toLowerCase() !== 'ok') {
      throw new Error(`Banco nvr.db do backup falhou na verificação de integridade (${integrity}).`);
    }
    const tables = new Set(
      testDb
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((r) => r.name)
    );
    for (const reqTable of ['users', 'cameras', 'settings']) {
      if (!tables.has(reqTable)) {
        throw new Error(`Backup incompatível: tabela obrigatória "${reqTable}" ausente.`);
      }
    }
    const counts = {
      cameras: testDb.prepare('SELECT COUNT(*) AS c FROM cameras').get().c,
      users: testDb.prepare('SELECT COUNT(*) AS c FROM users').get().c,
      authorizedFaces: tables.has('authorized_faces')
        ? testDb.prepare('SELECT COUNT(*) AS c FROM authorized_faces').get().c
        : 0,
      recordings: tables.has('recordings')
        ? testDb.prepare('SELECT COUNT(*) AS c FROM recordings').get().c
        : 0,
    };
    const recSetting = testDb.prepare("SELECT value FROM settings WHERE key = 'recordings_dir'").get();
    return {
      counts,
      recordingsDir: recSetting ? recSetting.value : '',
    };
  } finally {
    testDb.close();
  }
}

async function restoreBackupFromZip(zipBuffer, lifecycle = {}) {
  if (!Buffer.isBuffer(zipBuffer) || zipBuffer.length < 32) {
    throw new Error('Arquivo ZIP vazio ou inválido.');
  }

  const token = crypto.randomBytes(4).toString('hex');
  const workDir = ensureDir(path.join(os.tmpdir(), `netvigia-backup-imp-${Date.now()}-${token}`));
  const zipPath = path.join(workDir, 'upload.zip');
  const extractDir = path.join(workDir, 'extracted');

  try {
    fs.writeFileSync(zipPath, zipBuffer);
    await extractZipToDir(zipPath, extractDir);

    const rootDir = locateExtractedRoot(extractDir);
    const candidateDb = path.join(rootDir, 'nvr.db');
    const candidateKey = path.join(rootDir, '.netvigia-key');
    const candidateFaces = path.join(rootDir, 'faces');
    const candidateSnapshots = path.join(rootDir, 'snapshots');

    const dbSummary = validateCandidateDb(candidateDb);

    if (fs.existsSync(candidateKey)) {
      const rawKey = fs.readFileSync(candidateKey, 'utf8').trim();
      if (!/^[0-9a-f]{64}$/i.test(rawKey)) {
        throw new Error('Arquivo .netvigia-key no backup está corrompido.');
      }
    }

    const { dbPath, dataDir, keyPath, facesDir, defaultSnapshotsDir } = getActivePaths();
    const safetyDir = ensureDir(
      path.join(dataDir, 'backups', `pre-restore-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}`)
    );

    // Save an automatic safety snapshot of current DB and key before replacing anything
    try {
      const curDb = getDb();
      curDb.exec(`VACUUM INTO ${sqlStringLiteral(path.join(safetyDir, 'nvr.db'))}`);
      if (fs.existsSync(keyPath)) {
        fs.copyFileSync(keyPath, path.join(safetyDir, '.netvigia-key'));
      }
    } catch {
      // Best-effort pre-restore safety snapshot
    }

    if (typeof lifecycle.beforeSwap === 'function') {
      await lifecycle.beforeSwap();
    }

    closeDb();

    // Remove WAL/SHM sidecar files before swapping main database
    for (const suffix of ['-wal', '-shm']) {
      try {
        if (fs.existsSync(dbPath + suffix)) fs.unlinkSync(dbPath + suffix);
      } catch {}
    }

    fs.copyFileSync(candidateDb, dbPath);

    const warnings = [];
    if (fs.existsSync(candidateKey)) {
      fs.copyFileSync(candidateKey, keyPath);
    } else {
      warnings.push('Backup não continha .netvigia-key; credenciais antigas só abrirão se a chave atual for a mesma.');
    }

    if (fs.existsSync(candidateFaces)) {
      try {
        fs.rmSync(facesDir, { recursive: true, force: true });
      } catch {}
      copyDirRecursive(candidateFaces, facesDir);
    }

    // Re-open database (runs automatic migrations and reloads encryption key)
    resetCachedKey();
    const restoredConn = getDb();

    // Update stored photo_path inside authorized_faces to point to this machine's facesDir
    if (fs.existsSync(facesDir)) {
      const faceRows = restoredConn.prepare('SELECT id, photo_path, samples_json FROM authorized_faces').all();
      const updStmt = restoredConn.prepare('UPDATE authorized_faces SET photo_path = ?, samples_json = ? WHERE id = ?');
      for (const r of faceRows) {
        const nextPrimary = r.photo_path ? path.join(facesDir, path.basename(r.photo_path)) : '';
        let nextSamplesJson = r.samples_json;
        try {
          const parsed = JSON.parse(r.samples_json || '[]');
          if (Array.isArray(parsed)) {
            const remapped = parsed.map((s) =>
              s && s.photo_path ? { ...s, photo_path: path.join(facesDir, path.basename(s.photo_path)) } : s
            );
            nextSamplesJson = JSON.stringify(remapped);
          }
        } catch {}
        updStmt.run(nextPrimary, nextSamplesJson, r.id);
      }
    }

    // Restore snapshots if included in zip
    let restoredSnapshots = 0;
    if (fs.existsSync(candidateSnapshots)) {
      const targetSnapDir = getSetting('snapshots_dir', defaultSnapshotsDir) || defaultSnapshotsDir;
      const snapRootExists = fs.existsSync(path.parse(path.resolve(targetSnapDir)).root);
      const effectiveSnapDir = snapRootExists ? targetSnapDir : defaultSnapshotsDir;
      restoredSnapshots = copyDirRecursive(candidateSnapshots, effectiveSnapDir);
      if (!snapRootExists) {
        restoredConn
          .prepare("INSERT INTO settings (key, value) VALUES ('snapshots_dir', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
          .run(defaultSnapshotsDir);
        warnings.push(`Unidade de snapshots original não encontrada; restaurado em ${defaultSnapshotsDir}.`);
      }
    }

    // Check recordings directory availability on this machine
    if (dbSummary.recordingsDir) {
      const recRoot = path.parse(path.resolve(dbSummary.recordingsDir)).root;
      if (!fs.existsSync(recRoot)) {
        warnings.push(
          `A pasta de gravações configurada no backup (${dbSummary.recordingsDir}) aponta para uma unidade que não existe neste PC. Ajuste em Armazenamento se necessário.`
        );
      }
    }

    if (typeof lifecycle.afterSwap === 'function') {
      await lifecycle.afterSwap();
    }

    return {
      ok: true,
      preRestoreBackupDir: safetyDir,
      restored: {
        ...dbSummary.counts,
        snapshotsRestored: restoredSnapshots,
        hasKey: fs.existsSync(candidateKey),
      },
      warnings,
    };
  } finally {
    try {
      fs.rmSync(workDir, { recursive: true, force: true });
    } catch {}
  }
}

module.exports = {
  exportBackup,
  restoreBackupFromZip,
  getActivePaths,
};
