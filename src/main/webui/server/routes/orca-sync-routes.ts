/**
 * @fileoverview OrcaSlicer filament sync API routes for the WebUI server.
 *
 * Bridges the active printer's live material station (IFS) slots directly into
 * OrcaSlicer's OrcaSlicer.conf preset entry with a valid MD5 checksum, optional
 * material-to-preset mapping persistence, and safe OrcaSlicer close/relaunch.
 * Kept isolated in its own route module to minimize upstream merge conflicts.
 */

import { execFile, spawn } from 'child_process';
import * as crypto from 'crypto';
import { app, BrowserWindow, screen, shell } from 'electron';
import type { Response, Router } from 'express';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import { resolveAndEnsureCameraStream } from '../../../services/CameraStreamCoordinator.js';
import { getGo2rtcBinaryManager } from '../../../services/Go2rtcBinaryManager.js';
import { getGo2rtcService } from '../../../services/Go2rtcService.js';
import { getTrayService } from '../../../services/TrayService.js';
import { getCameraUserConfig, resolveCameraConfig } from '../../../utils/camera-utils.js';
import { toAppError } from '../../../utils/error.utils.js';
import type { AuthenticatedRequest } from '../auth-middleware.js';
import { type RouteDependencies, resolveContext, sendErrorResponse } from './route-helpers.js';

const execFileAsync = promisify(execFile);

interface OrcaSlotSelection {
  slotId: number;
  materialType: string;
  color: string;
  isEmpty: boolean;
  preset: string;
}

interface OrcaPresetEntry {
  machine?: string;
  filament?: string;
  filament_01?: string;
  filament_02?: string;
  filament_03?: string;
  filament_colors?: string;
  filament_multi_colors?: string;
  filament_color_types?: string;
  filament_is_mixed?: string;
  filament_mixed_components?: string;
  filament_mixed_gradient?: string;
  filament_mixed_gradient_curve?: string;
  filament_mixed_gradient_per_part?: string;
  filament_mixed_gradient_range?: string;
  filament_mixed_sublayer_ratios?: string;
  [key: string]: unknown;
}

interface OrcaConfData {
  app?: {
    preset_folder?: string;
    last_backup_path?: string;
  };
  presets?: {
    machine?: string;
  };
  orca_presets?: OrcaPresetEntry[];
  [key: string]: unknown;
}

const DEFAULT_MATERIAL_MAPPING: Record<string, string> = {
  PLA: 'Generic PLA @System',
  'HS PLA': 'Generic PLA @System',
  'PLA+': 'Generic PLA @System',
  'PLA SILK': 'Generic PLA @System',
  'PLA MATTE': 'Generic PLA @System',
  PETG: 'Generic PETG @System',
  'HS PETG': 'Generic PETG @System',
  ASA: 'Generic ASA @System',
  ABS: 'Generic ABS @System',
  TPU: 'Generic TPU @System',
  DEFAULT: 'Generic PLA @System',
};

function getOrcaDataDir(): string {
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(app.getPath('home'), 'AppData', 'Roaming');
    return path.join(appData, 'OrcaSlicer');
  }
  if (process.platform === 'darwin') {
    return path.join(app.getPath('home'), 'Library', 'Application Support', 'OrcaSlicer');
  }
  return path.join(app.getPath('home'), '.config', 'OrcaSlicer');
}

function getOrcaConfPath(): string {
  return path.join(getOrcaDataDir(), 'OrcaSlicer.conf');
}

function getMappingPath(): string {
  return path.join(app.getPath('userData'), 'orca-sync-mapping.json');
}

function loadMaterialMapping(): Record<string, string> {
  try {
    const raw = fs.readFileSync(getMappingPath(), 'utf8');
    const parsed = JSON.parse(raw) as Record<string, string>;
    return { ...DEFAULT_MATERIAL_MAPPING, ...parsed };
  } catch {
    return { ...DEFAULT_MATERIAL_MAPPING };
  }
}

function saveMaterialMapping(mapping: Record<string, string>): void {
  const filePath = getMappingPath();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(mapping, null, 2)}\n`, 'utf8');
}

function normalizeHexColor(hex: string | null | undefined): string {
  if (!hex || typeof hex !== 'string') {
    return '#26A69A';
  }
  let clean = hex.trim().toUpperCase();
  if (!clean.startsWith('#')) {
    clean = `#${clean}`;
  }
  return /^#[0-9A-F]{6}$/.test(clean) ? clean : '#26A69A';
}

function readOrcaConf(): { json: OrcaConfData; confPath: string } {
  const confPath = getOrcaConfPath();
  if (!fs.existsSync(confPath)) {
    throw new Error(`OrcaSlicer.conf not found at ${confPath}`);
  }
  const raw = fs.readFileSync(confPath, 'utf8');
  const idx = raw.lastIndexOf('# MD5 checksum ');
  const body = (idx >= 0 ? raw.slice(0, idx) : raw).trimEnd();
  return { json: JSON.parse(body) as OrcaConfData, confPath };
}

function writeOrcaConf(jsonObj: OrcaConfData): { md5: string; backupPath: string } {
  const confPath = getOrcaConfPath();
  const backupPath = `${confPath}.c5sync.bak`;
  if (fs.existsSync(confPath)) {
    fs.copyFileSync(confPath, backupPath);
  }
  const lfBody = JSON.stringify(jsonObj, null, '\t');
  const md5 = crypto.createHash('md5').update(lfBody, 'utf8').digest('hex').toUpperCase();
  const lineEnding = process.platform === 'win32' ? '\r\n' : '\n';
  const output = `${lfBody.replace(/\n/g, lineEnding)}${lineEnding}# MD5 checksum ${md5}${lineEnding}`;
  fs.writeFileSync(confPath, output, 'utf8');
  return { md5, backupPath };
}

function getOrcaUserDir(conf: OrcaConfData): string {
  const folder = conf.app?.preset_folder || 'default';
  const candidate = path.join(getOrcaDataDir(), 'user', folder);
  return fs.existsSync(candidate) ? candidate : path.join(getOrcaDataDir(), 'user', 'default');
}

function listOrcaFilamentPresets(conf: OrcaConfData): string[] {
  const presets = new Set<string>([
    'Generic PLA @System',
    'Generic PETG @System',
    'Generic ASA @System',
    'Generic ABS @System',
    'Generic TPU @System',
  ]);
  const userDir = getOrcaUserDir(conf);
  const dirs = [path.join(userDir, 'filament'), path.join(userDir, 'filament', 'base')];
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) {
      continue;
    }
    for (const file of fs.readdirSync(dir)) {
      if (!file.endsWith('.json')) {
        continue;
      }
      try {
        const data = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')) as { name?: string };
        if (data.name) {
          presets.add(data.name);
        }
      } catch {
        // Skip unreadable preset files
      }
    }
  }
  return Array.from(presets).sort((a, b) => a.localeCompare(b));
}

function resolveTargetMachineName(conf: OrcaConfData, preferredName?: string): string {
  const entries = conf.orca_presets ?? [];
  if (preferredName && entries.some((e) => e.machine === preferredName)) {
    return preferredName;
  }

  // Prefer active machine in OrcaSlicer if it's a Creator/Flashforge machine
  const activeMachine = conf.presets?.machine;
  if (activeMachine && /creator|flashforge|ad5x/i.test(activeMachine) && entries.some((e) => e.machine === activeMachine)) {
    return activeMachine;
  }

  // Otherwise scan user machine JSONs for host_type=flashforge
  const userDir = getOrcaUserDir(conf);
  const machineDir = path.join(userDir, 'machine');
  if (fs.existsSync(machineDir)) {
    for (const file of fs.readdirSync(machineDir)) {
      if (!file.endsWith('.json')) {
        continue;
      }
      try {
        const data = JSON.parse(fs.readFileSync(path.join(machineDir, file), 'utf8')) as {
          name?: string;
          host_type?: string;
        };
        if (data.host_type === 'flashforge' && data.name && entries.some((e) => e.machine === data.name)) {
          return data.name;
        }
      } catch {
        // ignore
      }
    }
  }

  const creatorEntry = entries.find((e) => e.machine && /creator|ad5x/i.test(e.machine));
  if (creatorEntry?.machine) {
    return creatorEntry.machine;
  }
  if (activeMachine && entries.some((e) => e.machine === activeMachine)) {
    return activeMachine;
  }
  throw new Error('No matching Creator 5 / Flashforge machine preset found in OrcaSlicer.conf');
}

function mapMaterialToPreset(
  materialType: string,
  mapping: Record<string, string>,
  availablePresets: string[]
): string {
  const key = (materialType || '').trim().toUpperCase();
  const pick = (candidate: string | undefined): string | null =>
    candidate && availablePresets.includes(candidate) ? candidate : null;

  const exact = pick(mapping[key]);
  if (exact) {
    return exact;
  }
  for (const [matKey, presetName] of Object.entries(mapping)) {
    if (matKey !== 'DEFAULT' && key.includes(matKey.toUpperCase())) {
      const matched = pick(presetName);
      if (matched) {
        return matched;
      }
    }
  }

  // Prefer C5 Baseline - <MAT> over Generic @System when available
  const baseMat = key.replace(/^HS\s+/, '').replace(/\s+(MATTE|SILK|PRO|\+)$/, '').trim();
  const c5Baseline = pick(`C5 Baseline - ${baseMat}`);
  if (c5Baseline) {
    return c5Baseline;
  }

  return pick(mapping.DEFAULT) || availablePresets[0] || 'Generic PLA @System';
}

async function isOrcaSlicerRunning(): Promise<boolean> {
  if (process.platform !== 'win32') {
    return false;
  }
  try {
    const { stdout } = await execFileAsync('tasklist', ['/FI', 'IMAGENAME eq orca-slicer.exe', '/NH']);
    return stdout.toLowerCase().includes('orca-slicer.exe');
  } catch {
    return false;
  }
}

async function getRunningOrcaExePath(): Promise<string | null> {
  if (process.platform !== 'win32') {
    return null;
  }
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        "(Get-Process -Name 'orca-slicer' -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Path)",
      ],
      { timeout: 5000 }
    );
    const p = stdout.trim();
    return p && fs.existsSync(p) ? p : null;
  } catch {
    return null;
  }
}

async function closeOrcaSlicerGracefully(maxWaitMs = 25000): Promise<boolean> {
  if (process.platform !== 'win32') {
    return true;
  }
  if (!(await isOrcaSlicerRunning())) {
    return true;
  }
  try {
    await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        "Get-Process -Name 'orca-slicer' -ErrorAction SilentlyContinue | ForEach-Object { try { [void]$_.CloseMainWindow() } catch {} }",
      ],
      { timeout: 8000 }
    );
  } catch {
    // Continue polling even if CloseMainWindow command returned non-zero
  }

  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 350));
    if (!(await isOrcaSlicerRunning())) {
      // Give OrcaSlicer a brief moment to finish flushing OrcaSlicer.conf before we edit it
      await new Promise((resolve) => setTimeout(resolve, 600));
      return true;
    }
  }
  return false;
}

async function forceCloseOrcaSlicer(maxWaitMs = 8000): Promise<boolean> {
  if (process.platform !== 'win32') {
    return true;
  }
  if (!(await isOrcaSlicerRunning())) {
    return true;
  }
  try {
    await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        "Get-Process -Name 'orca-slicer' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue",
      ],
      { timeout: 6000 }
    );
  } catch {
    // Continue polling
  }

  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    if (!(await isOrcaSlicerRunning())) {
      await new Promise((resolve) => setTimeout(resolve, 400));
      return true;
    }
  }
  return false;
}

function patchProjectSettingsJson(raw: string, normalizedSlots: OrcaSlotSelection[]): string | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const existingIds = Array.isArray(parsed.filament_settings_id)
      ? (parsed.filament_settings_id as string[])
      : null;
    if (!existingIds || existingIds.length === 0) {
      return null;
    }

    // Preserve exact array length so we never mismatch Orca's per-filament parameter arrays
    const count = Math.min(existingIds.length, normalizedSlots.length);
    const updateStringArray = (key: string, values: string[]): void => {
      if (Array.isArray(parsed[key])) {
        const arr = [...(parsed[key] as unknown[])];
        for (let i = 0; i < count && i < arr.length; i++) {
          arr[i] = values[i];
        }
        parsed[key] = arr;
      }
    };

    const colors = normalizedSlots.map((s) => normalizeHexColor(s.color));
    const presets = normalizedSlots.map((s) => s.preset);
    const types = normalizedSlots.map((s) => (s.materialType || 'PLA').trim() || 'PLA');
    const colorTypes = normalizedSlots.map(() => '1');

    updateStringArray('filament_colour', colors);
    updateStringArray('filament_multi_colour', colors);
    updateStringArray('filament_colour_type', colorTypes);
    updateStringArray('filament_settings_id', presets);
    updateStringArray('filament_type', types);

    return `${JSON.stringify(parsed, null, '\t')}\n`;
  } catch {
    return null;
  }
}

function writeSyncTrace(message: string): void {
  try {
    const logPath = path.join(app.getPath('userData'), 'logs', 'orca-sync-trace.log');
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.appendFileSync(logPath, `${new Date().toISOString()} ${message}\n`, 'utf8');
  } catch {
    // Non-fatal trace logging error
  }
}

function encodePowerShellCommand(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

async function patchRecoveryArchive3mf(
  backupDir: string,
  normalizedSlots: OrcaSlotSelection[]
): Promise<boolean> {
  if (process.platform !== 'win32') {
    return false;
  }
  const archivePath = path.join(backupDir, '.3mf');
  if (!fs.existsSync(archivePath)) {
    writeSyncTrace(`patchRecoveryArchive3mf: missing ${archivePath}`);
    return false;
  }

  const tmpJsonPath = path.join(os.tmpdir(), `c5-orca-proj-${Date.now()}.json`);
  try {
    // 1. Extract Metadata/project_settings.config from .3mf into a temp file
    const extractScript = `
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$z = [System.IO.Compression.ZipFile]::OpenRead(${JSON.stringify(archivePath)})
try {
  $entry = $z.GetEntry('Metadata/project_settings.config')
  if (-not $entry) { exit 2 }
  $sr = New-Object System.IO.StreamReader($entry.Open(), [System.Text.Encoding]::UTF8)
  try {
    $txt = $sr.ReadToEnd()
  } finally {
    $sr.Close()
  }
  [System.IO.File]::WriteAllText(${JSON.stringify(tmpJsonPath)}, $txt, (New-Object System.Text.UTF8Encoding($false)))
} finally {
  $z.Dispose()
}
`;
    await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-WindowStyle', 'Hidden', '-EncodedCommand', encodePowerShellCommand(extractScript)],
      { timeout: 10000 }
    );

    if (!fs.existsSync(tmpJsonPath)) {
      writeSyncTrace('patchRecoveryArchive3mf: extract did not create temp json');
      return false;
    }

    // 2. Patch JSON cleanly in Node.js
    const original = fs.readFileSync(tmpJsonPath, 'utf8');
    const patched = patchProjectSettingsJson(original, normalizedSlots);
    if (!patched) {
      writeSyncTrace('patchRecoveryArchive3mf: patchProjectSettingsJson returned null');
      return false;
    }
    fs.writeFileSync(tmpJsonPath, patched, 'utf8');

    // 3. Replace Metadata/project_settings.config inside the .3mf archive
    const replaceScript = `
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$z = [System.IO.Compression.ZipFile]::Open(${JSON.stringify(archivePath)}, [System.IO.Compression.ZipArchiveMode]::Update)
try {
  $existing = $z.GetEntry('Metadata/project_settings.config')
  if ($existing) { $existing.Delete() }
  $newEntry = $z.CreateEntry('Metadata/project_settings.config', [System.IO.Compression.CompressionLevel]::Optimal)
  $bytes = [System.IO.File]::ReadAllBytes(${JSON.stringify(tmpJsonPath)})
  $s = $newEntry.Open()
  try {
    $s.Write($bytes, 0, $bytes.Length)
  } finally {
    $s.Close()
  }
} finally {
  $z.Dispose()
}
`;
    await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-WindowStyle', 'Hidden', '-EncodedCommand', encodePowerShellCommand(replaceScript)],
      { timeout: 10000 }
    );

    writeSyncTrace(`patchRecoveryArchive3mf: patched ${archivePath}`);
    return true;
  } catch (error) {
    writeSyncTrace(`patchRecoveryArchive3mf error: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  } finally {
    try {
      if (fs.existsSync(tmpJsonPath)) {
        fs.unlinkSync(tmpJsonPath);
      }
    } catch {
      // ignore temp cleanup error
    }
  }
}

function findNewestLockedBackupDir(): string | null {
  const baseDir = path.join(os.tmpdir(), 'orcaslicer_model');
  if (!fs.existsSync(baseDir)) {
    return null;
  }
  let best: { dir: string; mtimeMs: number } | null = null;
  try {
    for (const day of fs.readdirSync(baseDir, { withFileTypes: true })) {
      if (!day.isDirectory()) continue;
      const dayPath = path.join(baseDir, day.name);
      for (const session of fs.readdirSync(dayPath, { withFileTypes: true })) {
        if (!session.isDirectory()) continue;
        const sessionPath = path.join(dayPath, session.name);
        const archivePath = path.join(sessionPath, '.3mf');
        const lockPath = path.join(sessionPath, 'lock.txt');
        if (fs.existsSync(archivePath) && fs.existsSync(lockPath)) {
          const stat = fs.statSync(archivePath);
          if (!best || stat.mtimeMs > best.mtimeMs) {
            best = { dir: sessionPath, mtimeMs: stat.mtimeMs };
          }
        }
      }
    }
  } catch {
    return null;
  }
  return best?.dir ?? null;
}

async function patchActiveOrcaRecoveryConfig(
  conf: OrcaConfData,
  normalizedSlots: OrcaSlotSelection[]
): Promise<boolean> {
  const candidateDirs = new Set<string>();
  const backupPathRaw = conf.app?.last_backup_path;
  if (backupPathRaw && typeof backupPathRaw === 'string') {
    candidateDirs.add(path.normalize(backupPathRaw));
  }
  const newestLocked = findNewestLockedBackupDir();
  if (newestLocked) {
    candidateDirs.add(newestLocked);
  }

  let patchedAny = false;
  for (const backupDir of candidateDirs) {
    if (!fs.existsSync(backupDir)) {
      continue;
    }

    // Patch Metadata/project_settings.config inside the hidden .3mf archive (what Orca Restore actually loads)
    if (await patchRecoveryArchive3mf(backupDir, normalizedSlots)) {
      patchedAny = true;
    }

    // Also patch all _temp_*.config snapshots in the backup dir so everything stays consistent
    try {
      for (const entry of fs.readdirSync(backupDir)) {
        if (!/^_temp_\d+\.config$/i.test(entry)) {
          continue;
        }
        const fullPath = path.join(backupDir, entry);
        const raw = fs.readFileSync(fullPath, 'utf8');
        const patched = patchProjectSettingsJson(raw, normalizedSlots);
        if (patched) {
          fs.writeFileSync(fullPath, patched, 'utf8');
          patchedAny = true;
        }
      }
    } catch {
      // Non-fatal
    }
  }

  writeSyncTrace(`patchActiveOrcaRecoveryConfig: dirs=${Array.from(candidateDirs).join(';')} patchedAny=${patchedAny}`);
  return patchedAny;
}

/**
 * One-shot Windows UI Automation watcher scoped strictly to this single sync relaunch.
 * Scans ONLY small modal dialog windows owned by orca-slicer.exe (skipping the huge main
 * WebView2 window so it never hangs), clicks Restore/Yes/OK (with wxWidgets mouse fallback),
 * and exits immediately. Never runs on normal launches or real power-loss recoveries.
 */
function triggerOneShotOrcaRestoreClick(maxWaitMs = 25000): void {
  if (process.platform !== 'win32') {
    return;
  }

  const logPath = path.join(app.getPath('userData'), 'logs', 'orca-restore-last.log');
  writeSyncTrace(`Spawning one-shot restore watcher (log=${logPath})`);

  const psScript = `
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Windows.Forms
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class OrcaClickHelper {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, int dx, int dy, uint dwData, UIntPtr dwExtraInfo);
  public static void ClickAt(int x, int y) {
    SetCursorPos(x, y);
    System.Threading.Thread.Sleep(40);
    mouse_event(0x0002, 0, 0, 0, UIntPtr.Zero);
    System.Threading.Thread.Sleep(40);
    mouse_event(0x0004, 0, 0, 0, UIntPtr.Zero);
  }
}
"@
$logPath = ${JSON.stringify(logPath)}
function Write-Log([string]$msg) {
  try {
    $dir = [System.IO.Path]::GetDirectoryName($logPath)
    if ($dir -and -not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    Add-Content -Path $logPath -Value "$(Get-Date -Format 'HH:mm:ss.fff') $msg"
  } catch {}
}
try {
  $dir = [System.IO.Path]::GetDirectoryName($logPath)
  if ($dir -and -not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
  Set-Content -Path $logPath -Value "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') Watcher started (window=${maxWaitMs}ms)"
} catch {}
$deadline = [DateTime]::UtcNow.AddMilliseconds(${maxWaitMs})
$loggedDialogs = @{}
while ([DateTime]::UtcNow -lt $deadline) {
  Start-Sleep -Milliseconds 300
  $pids = @(Get-Process -Name 'orca-slicer' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id)
  if ($pids.Count -eq 0) { continue }
  $root = [System.Windows.Automation.AutomationElement]::RootElement
  $winCond = New-Object System.Windows.Automation.PropertyCondition(
    [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
    [System.Windows.Automation.ControlType]::Window
  )
  $topWindows = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $winCond)
  $dialogs = New-Object System.Collections.Generic.List[System.Windows.Automation.AutomationElement]
  foreach ($w in $topWindows) {
    try {
      if ($pids -notcontains $w.Current.ProcessId) { continue }
      $wRect = $w.Current.BoundingRectangle
      $wName = ($w.Current.Name + '')
      # Collect direct child windows of the main OrcaSlicer frame (fast: TreeScope.Children only)
      $directChildren = $w.FindAll([System.Windows.Automation.TreeScope]::Children, $winCond)
      foreach ($cw in $directChildren) { $dialogs.Add($cw) }
      # Also consider top-level small dialog windows (skip main OrcaSlicer frame)
      if ($wRect.Width -gt 120 -and $wRect.Width -lt 950 -and $wName -notmatch 'OrcaSlicer$') {
        $dialogs.Add($w)
      }
    } catch {}
  }
  foreach ($dlg in $dialogs) {
    try {
      $dlgRect = $dlg.Current.BoundingRectangle
      if ($dlgRect.Width -le 0 -or $dlgRect.Width -gt 950) { continue }
      $dlgTitle = ($dlg.Current.Name + '')
      $all = $dlg.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
      $names = New-Object System.Collections.Generic.List[string]
      if ($dlgTitle) { $names.Add($dlgTitle) }
      foreach ($el in $all) {
        $n = ($el.Current.Name + '').Trim()
        if ($n) { $names.Add($n) }
      }
      $blob = ($names -join ' | ')
      $key = "$dlgTitle|$($all.Count)"
      if (-not $loggedDialogs.ContainsKey($key)) {
        $loggedDialogs[$key] = $true
        Write-Log "Saw dialog title='$dlgTitle' size=$([int]$dlgRect.Width)x$([int]$dlgRect.Height) items='$($blob.Substring(0, [Math]::Min(280, $blob.Length)))'"
      }
      $isRecovery = ($blob -match '(?i)restore|recover|backup|unexpected|abnormal|previous project|last time|crashed')
      if (-not $isRecovery) { continue }
      $target = $null
      foreach ($el in $all) {
        $n = ($el.Current.Name + '').Trim()
        if ($n -match '(?i)^restore$' -or $n -match '(?i)^restore\b') {
          $rect = $el.Current.BoundingRectangle
          if ($rect.Width -gt 20 -and $rect.Height -gt 12 -and $rect.Width -lt 320) {
            $target = $el
            break
          }
        }
      }
      if (-not $target) {
        foreach ($el in $all) {
          $n = ($el.Current.Name + '').Trim()
          if ($n -match '(?i)^yes$|^ok$') {
            $rect = $el.Current.BoundingRectangle
            if ($rect.Width -gt 20 -and $rect.Height -gt 12 -and $rect.Width -lt 260) {
              $target = $el
              break
            }
          }
        }
      }
      if ($target) {
        Write-Log "Clicking target='$($target.Current.Name)' type='$($target.Current.ControlType.ProgrammaticName)'"
        $invoked = $false
        try {
          $pat = $null
          if ($target.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pat)) {
            $pat.Invoke()
            $invoked = $true
            Write-Log "Invoked via UIA InvokePattern"
          }
        } catch {}
        if (-not $invoked) {
          $rect = $target.Current.BoundingRectangle
          $cx = [int]($rect.X + ($rect.Width / 2))
          $cy = [int]($rect.Y + ($rect.Height / 2))
          $prevPos = [System.Windows.Forms.Cursor]::Position
          try { [OrcaClickHelper]::SetForegroundWindow([IntPtr]$dlg.Current.NativeWindowHandle) | Out-Null } catch {}
          Start-Sleep -Milliseconds 60
          [OrcaClickHelper]::ClickAt($cx, $cy)
          Start-Sleep -Milliseconds 60
          [OrcaClickHelper]::SetCursorPos($prevPos.X, $prevPos.Y) | Out-Null
          Write-Log "Clicked via mouse fallback at ($cx, $cy)"
        }
        exit 0
      }
    } catch {}
  }
}
Write-Log "Watcher timed out without finding recovery dialog"
`;

  try {
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-WindowStyle', 'Hidden', '-EncodedCommand', encodePowerShellCommand(psScript)],
      {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      }
    );
    child.unref();
  } catch (error) {
    writeSyncTrace(`Failed to spawn restore watcher: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function launchOrcaSlicer(preferredExePath?: string | null): Promise<boolean> {
  if (process.platform !== 'win32') {
    return false;
  }
  const candidates = [
    preferredExePath || '',
    'C:\\Program Files\\OrcaSlicer\\orca-slicer.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'OrcaSlicer', 'orca-slicer.exe'),
    'C:\\Program Files (x86)\\OrcaSlicer\\orca-slicer.exe',
  ];
  const exePath = candidates.find((p) => p && fs.existsSync(p));
  if (!exePath) {
    return false;
  }

  try {
    const errMsg = await shell.openPath(exePath);
    if (!errMsg) {
      return true;
    }
  } catch {
    // Fall through to detached spawn fallback
  }

  try {
    const cleanEnv = { ...process.env };
    delete cleanEnv.ELECTRON_RUN_AS_NODE;
    const child = spawn(exePath, [], {
      cwd: path.dirname(exePath),
      env: cleanEnv,
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export function registerOrcaSyncRoutes(router: Router, deps: RouteDependencies): void {
  router.get('/orca-sync/status', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const contextResult = resolveContext(req, deps, { requireBackendReady: true });
      if (!contextResult.success) {
        return sendErrorResponse(res, contextResult.statusCode, contextResult.error);
      }

      const { contextId } = contextResult;
      // Trigger a fresh status poll so recently changed spool colors are immediately reflected
      try {
        await deps.backendManager.getPrinterStatus(contextId);
      } catch {
        // Fall back to cached status if live poll fails
      }
      const matStatus = deps.backendManager.getMaterialStationStatus(contextId);
      if (!matStatus || !Array.isArray(matStatus.slots) || matStatus.slots.length === 0) {
        return sendErrorResponse(res, 404, 'Material station slots are not available on the active printer');
      }

      const { json: conf } = readOrcaConf();
      const machineName = resolveTargetMachineName(conf);
      const availablePresets = listOrcaFilamentPresets(conf);
      const mapping = loadMaterialMapping();
      const orcaRunning = await isOrcaSlicerRunning();

      const slots = [...matStatus.slots]
        .sort((a, b) => a.slotId - b.slotId)
        .slice(0, 4)
        .map((s) => {
          const materialType = (s.materialType || '').trim() || 'PLA';
          return {
            slotId: s.slotId,
            materialType,
            materialColor: normalizeHexColor(s.materialColor),
            isEmpty: Boolean(s.isEmpty),
            suggestedPreset: mapMaterialToPreset(materialType, mapping, availablePresets),
          };
        });

      return res.json({
        success: true,
        machineName,
        orcaRunning,
        slots,
        availablePresets,
        materialMapping: mapping,
      });
    } catch (error) {
      const appError = toAppError(error);
      return sendErrorResponse(res, 500, appError.message);
    }
  });

  router.post('/orca-sync/mapping', (req: AuthenticatedRequest, res: Response) => {
    try {
      const body = (req.body ?? {}) as { mapping?: Record<string, string> };
      if (!body.mapping || typeof body.mapping !== 'object') {
        return sendErrorResponse(res, 400, 'Missing mapping object');
      }
      const current = loadMaterialMapping();
      for (const [rawKey, rawVal] of Object.entries(body.mapping)) {
        const k = rawKey.trim().toUpperCase();
        const v = typeof rawVal === 'string' ? rawVal.trim() : '';
        if (k && v) {
          current[k] = v;
        }
      }
      saveMaterialMapping(current);
      return res.json({ success: true, materialMapping: current });
    } catch (error) {
      const appError = toAppError(error);
      return sendErrorResponse(res, 500, appError.message);
    }
  });

  router.post('/orca-sync/sync', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const body = (req.body ?? {}) as {
        slots?: OrcaSlotSelection[];
        saveMapping?: boolean;
        materialMapping?: Record<string, string>;
        relaunchOrca?: boolean;
        preserveProject?: boolean;
        machineName?: string;
      };

      const relaunchOrca = Boolean(body.relaunchOrca);
      const preserveProject = body.preserveProject !== false;
      const wasRunning = await isOrcaSlicerRunning();
      const detectedExePath = relaunchOrca && wasRunning ? await getRunningOrcaExePath() : null;
      writeSyncTrace(
        `POST /orca-sync/sync relaunchOrca=${relaunchOrca} preserveProject=${preserveProject} wasRunning=${wasRunning} exe=${detectedExePath || 'default'}`
      );

      if (relaunchOrca && wasRunning) {
        const closed = preserveProject
          ? await forceCloseOrcaSlicer(8000)
          : await closeOrcaSlicerGracefully(25000);
        if (!closed) {
          return sendErrorResponse(
            res,
            409,
            'Could not close OrcaSlicer automatically (it may have an unsaved project prompt). Close OrcaSlicer manually and try again.'
          );
        }
      }

      const { json: conf } = readOrcaConf();
      const targetMachineName = resolveTargetMachineName(conf, body.machineName);
      const availablePresets = listOrcaFilamentPresets(conf);
      const mapping = loadMaterialMapping();

      let selections = body.slots;
      if (!Array.isArray(selections) || selections.length === 0) {
        const contextResult = resolveContext(req, deps, { requireBackendReady: true });
        if (!contextResult.success) {
          return sendErrorResponse(res, contextResult.statusCode, contextResult.error);
        }
        const matStatus = deps.backendManager.getMaterialStationStatus(contextResult.contextId);
        if (!matStatus || !Array.isArray(matStatus.slots) || matStatus.slots.length === 0) {
          return sendErrorResponse(res, 404, 'Material station slots are not available on the active printer');
        }
        selections = [...matStatus.slots]
          .sort((a, b) => a.slotId - b.slotId)
          .slice(0, 4)
          .map((s) => {
            const materialType = (s.materialType || '').trim() || 'PLA';
            return {
              slotId: s.slotId,
              materialType,
              color: normalizeHexColor(s.materialColor),
              isEmpty: Boolean(s.isEmpty),
              preset: mapMaterialToPreset(materialType, mapping, availablePresets),
            };
          });
      }

      if (body.materialMapping && typeof body.materialMapping === 'object') {
        for (const [rawKey, rawVal] of Object.entries(body.materialMapping)) {
          const k = rawKey.trim().toUpperCase();
          const v = typeof rawVal === 'string' ? rawVal.trim() : '';
          if (k && v) {
            mapping[k] = v;
          }
        }
        saveMaterialMapping(mapping);
      } else if (body.saveMapping) {
        for (const s of selections) {
          if (s.materialType && s.preset && !s.isEmpty) {
            mapping[s.materialType.trim().toUpperCase()] = s.preset;
          }
        }
        saveMaterialMapping(mapping);
      }

      const entries = conf.orca_presets ?? [];
      const target = entries.find((e) => e.machine === targetMachineName);
      if (!target) {
        return sendErrorResponse(res, 404, `Preset entry for "${targetMachineName}" not found in OrcaSlicer.conf`);
      }

      const normalizedSlots = selections.slice(0, 4);
      while (normalizedSlots.length < 4) {
        normalizedSlots.push({
          slotId: normalizedSlots.length + 1,
          materialType: 'PLA',
          color: '#26A69A',
          isEmpty: true,
          preset: 'Generic PLA @System',
        });
      }

      target.filament = normalizedSlots[0].preset;
      target.filament_01 = normalizedSlots[1].preset;
      target.filament_02 = normalizedSlots[2].preset;
      target.filament_03 = normalizedSlots[3].preset;

      const colorsCsv = normalizedSlots.map((s) => normalizeHexColor(s.color)).join(',');
      target.filament_colors = colorsCsv;
      target.filament_multi_colors = colorsCsv;
      target.filament_color_types = '1,1,1,1';
      target.filament_is_mixed = '0,0,0,0';
      target.filament_mixed_components = '|||';
      target.filament_mixed_gradient = '0,0,0,0';
      target.filament_mixed_gradient_curve = ';;;';
      target.filament_mixed_gradient_per_part = '0,0,0,0';
      target.filament_mixed_gradient_range = '|||';
      target.filament_mixed_sublayer_ratios = '|||';

      const { md5 } = writeOrcaConf(conf);
      const patchedRecovery =
        relaunchOrca && wasRunning && preserveProject
          ? await patchActiveOrcaRecoveryConfig(conf, normalizedSlots)
          : false;
      const relaunched = relaunchOrca ? await launchOrcaSlicer(detectedExePath) : false;
      writeSyncTrace(`sync result: md5=${md5} patchedRecovery=${patchedRecovery} relaunched=${relaunched}`);

      if (relaunched && wasRunning && preserveProject) {
        triggerOneShotOrcaRestoreClick(25000);
      }

      return res.json({
        success: true,
        machineName: targetMachineName,
        md5,
        relaunched,
        patchedRecovery,
        orcaWasRunning: wasRunning,
        slots: normalizedSlots,
      });
    } catch (error) {
      const appError = toAppError(error);
      return sendErrorResponse(res, 500, appError.message);
    }
  });

  router.get('/orca-sync/hd-thumbnail', async (req: AuthenticatedRequest, res: Response) => {
    try {
      let jobName = typeof req.query.jobName === 'string' ? req.query.jobName.trim() : '';
      let totalLayers = typeof req.query.totalLayers === 'string' ? Number.parseInt(req.query.totalLayers, 10) : 0;

      if (!jobName) {
        const contextResult = resolveContext(req, deps, { requireBackendReady: true });
        if (contextResult.success) {
          const statusRes = await deps.backendManager.getPrinterStatus(contextResult.contextId);
          const status = statusRes.status as { currentJob?: string; totalLayers?: number } | undefined;
          if (status?.currentJob) {
            jobName = status.currentJob;
          }
          if (!totalLayers && typeof status?.totalLayers === 'number') {
            totalLayers = status.totalLayers;
          }
        }
      }

      if (!jobName) {
        return res.json({ success: false, error: 'No active job' });
      }

      const match = resolveAndCacheHdThumbnail(jobName, Number.isFinite(totalLayers) ? totalLayers : 0);
      if (!match) {
        return res.json({ success: false, error: 'No matching OrcaSlicer HD thumbnail found' });
      }

      return res.json({
        success: true,
        jobName,
        width: match.width,
        height: match.height,
        source: match.source,
        dataUrl: match.base64 ? `data:image/png;base64,${match.base64}` : undefined,
        estimatedWeight: match.weightGrams,
        estimatedLength: match.lengthMeters,
        estimatedTimeText: match.estimatedTimeText,
        plateType: match.plateType,
      });
    } catch (error) {
      const appError = toAppError(error);
      return sendErrorResponse(res, 500, appError.message);
    }
  });

  router.get('/orca-sync/camera-pip', (_req: AuthenticatedRequest, res: Response) => {
    return res.json({
      success: true,
      open: isCameraPipOpen(),
      pinned: cameraPipPinned,
    });
  });

  router.post('/orca-sync/camera-pip', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const body = (req.body ?? {}) as { action?: 'toggle' | 'open' | 'close' };
      const action = body.action ?? 'toggle';

      if (action === 'close' || (action === 'toggle' && isCameraPipOpen())) {
        closeCameraPipWindow();
        return res.json({ success: true, open: false, pinned: cameraPipPinned });
      }

      const contextResult = resolveContext(req, deps, {
        requireBackendReady: true,
        requireBackendInstance: true,
      });
      if (!contextResult.success) {
        return sendErrorResponse(res, contextResult.statusCode, contextResult.error);
      }

      const opened = await openCameraPipWindow(deps, contextResult.contextId);
      if (!opened.success) {
        return sendErrorResponse(res, 503, opened.error || 'Camera not available for this printer');
      }

      return res.json({ success: true, open: true, pinned: cameraPipPinned });
    } catch (error) {
      const appError = toAppError(error);
      return sendErrorResponse(res, 500, appError.message);
    }
  });

  startHdThumbnailBackgroundCapture(deps);
  registerCameraPipLifecycle(deps);
}

interface HdThumbCandidate {
  filePath: string;
  mtimeMs: number;
  sessionDir: string;
}

interface ExtractedThumb {
  width: number;
  height: number;
  base64: string;
  mtimeMs: number;
  weightGrams?: number;
  lengthMeters?: number;
  estimatedTimeText?: string;
  plateType?: string;
  source?: 'live' | 'cache';
}

interface CachedThumbMeta {
  width?: number;
  height?: number;
  mtimeMs?: number;
  weightGrams?: number;
  lengthMeters?: number;
  estimatedTimeText?: string;
  plateType?: string;
}

let hdCaptureTimerStarted = false;

function getHdThumbCacheDir(): string {
  return path.join(app.getPath('userData'), 'hd-thumbnails');
}

function getHdThumbCacheBase(jobName: string): string {
  const safe = jobName.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 120);
  const hash = crypto.createHash('md5').update(jobName, 'utf8').digest('hex').slice(0, 8);
  return path.join(getHdThumbCacheDir(), `${safe}_${hash}`);
}

function getHdThumbCacheFile(jobName: string): string {
  return `${getHdThumbCacheBase(jobName)}.png`;
}

function getHdThumbMetaFile(jobName: string): string {
  return `${getHdThumbCacheBase(jobName)}.meta.json`;
}

function readPngDimensions(buf: Buffer): { width: number; height: number } {
  if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return {
      width: buf.readUInt32BE(16),
      height: buf.readUInt32BE(20),
    };
  }
  return { width: 0, height: 0 };
}

function saveHdThumbToCache(jobName: string, thumb: ExtractedThumb): void {
  try {
    const cacheFile = getHdThumbCacheFile(jobName);
    const metaFile = getHdThumbMetaFile(jobName);
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    const mtime = new Date(thumb.mtimeMs);
    if (thumb.base64) {
      const buf = Buffer.from(thumb.base64, 'base64');
      fs.writeFileSync(cacheFile, buf);
      fs.utimesSync(cacheFile, mtime, mtime);
    }
    const meta: CachedThumbMeta = {
      width: thumb.width,
      height: thumb.height,
      mtimeMs: thumb.mtimeMs,
      weightGrams: thumb.weightGrams,
      lengthMeters: thumb.lengthMeters,
      estimatedTimeText: thumb.estimatedTimeText,
      plateType: thumb.plateType,
    };
    fs.writeFileSync(metaFile, `${JSON.stringify(meta)}\n`, 'utf8');
    fs.utimesSync(metaFile, mtime, mtime);
  } catch {
    // Non-fatal cache write error
  }
}

function loadHdThumbFromCache(jobName: string): ExtractedThumb | null {
  try {
    const cacheFile = getHdThumbCacheFile(jobName);
    const metaFile = getHdThumbMetaFile(jobName);
    let base64 = '';
    let width = 0;
    let height = 0;
    let mtimeMs = 0;
    let weightGrams: number | undefined;
    let lengthMeters: number | undefined;
    let estimatedTimeText: string | undefined;
    let plateType: string | undefined;

    if (fs.existsSync(cacheFile)) {
      const stat = fs.statSync(cacheFile);
      const buf = fs.readFileSync(cacheFile);
      if (buf.length >= 64) {
        const dims = readPngDimensions(buf);
        width = dims.width;
        height = dims.height;
        base64 = buf.toString('base64');
        mtimeMs = stat.mtimeMs;
      }
    }

    if (fs.existsSync(metaFile)) {
      const stat = fs.statSync(metaFile);
      const parsed = JSON.parse(fs.readFileSync(metaFile, 'utf8')) as CachedThumbMeta;
      if (typeof parsed.weightGrams === 'number' && Number.isFinite(parsed.weightGrams)) {
        weightGrams = parsed.weightGrams;
      }
      if (typeof parsed.lengthMeters === 'number' && Number.isFinite(parsed.lengthMeters)) {
        lengthMeters = parsed.lengthMeters;
      }
      if (typeof parsed.estimatedTimeText === 'string' && parsed.estimatedTimeText.trim()) {
        estimatedTimeText = parsed.estimatedTimeText.trim();
      }
      if (typeof parsed.plateType === 'string' && parsed.plateType.trim()) {
        plateType = parsed.plateType.trim();
      }
      if (!mtimeMs) {
        mtimeMs = typeof parsed.mtimeMs === 'number' ? parsed.mtimeMs : stat.mtimeMs;
      }
    }

    if (!base64 && weightGrams === undefined && lengthMeters === undefined && !estimatedTimeText && !plateType) {
      return null;
    }

    return {
      width,
      height,
      base64,
      mtimeMs,
      weightGrams,
      lengthMeters,
      estimatedTimeText,
      plateType,
      source: 'cache',
    };
  } catch {
    return null;
  }
}

function resolveAndCacheHdThumbnail(jobName: string, totalLayers: number): ExtractedThumb | null {
  const live = findOrcaHdThumbnail(jobName, totalLayers);
  const cached = loadHdThumbFromCache(jobName);

  // Prefer live OrcaSlicer temp thumbnail whenever available and at least as new as cache
  // (so re-slicing the exact same filename in a new color immediately refreshes the cache)
  if (live) {
    if (!cached || live.mtimeMs >= cached.mtimeMs) {
      saveHdThumbToCache(jobName, live);
      return { ...live, source: 'live' };
    }
  }

  return cached ?? (live ? { ...live, source: 'live' } : null);
}

function startHdThumbnailBackgroundCapture(deps: RouteDependencies): void {
  if (hdCaptureTimerStarted) {
    return;
  }
  hdCaptureTimerStarted = true;

  const timer = setInterval(() => {
    void (async () => {
      try {
        const activeId = deps.contextManager.getActiveContextId();
        if (!activeId) {
          return;
        }
        const statusRes = await deps.backendManager.getPrinterStatus(activeId);
        const status = statusRes.status as {
          printerState?: string;
          currentJob?: string;
          totalLayers?: number;
        } | undefined;
        const job = status?.currentJob?.trim();
        const state = (status?.printerState || '').toLowerCase();
        if (job && (state === 'printing' || state === 'preparing' || state === 'paused' || state === 'busy')) {
          resolveAndCacheHdThumbnail(job, typeof status?.totalLayers === 'number' ? status.totalLayers : 0);
        }
      } catch {
        // Silent background capture
      }
    })();
  }, 10000);
  timer.unref();
}

function collectRecentOrcaTempGcodes(maxFiles = 12): HdThumbCandidate[] {
  const baseDir = path.join(os.tmpdir(), 'orcaslicer_model');
  if (!fs.existsSync(baseDir)) {
    return [];
  }

  const candidates: HdThumbCandidate[] = [];
  try {
    const dayDirs = fs
      .readdirSync(baseDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => path.join(baseDir, d.name));

    for (const dayDir of dayDirs) {
      let sessions: fs.Dirent[] = [];
      try {
        sessions = fs.readdirSync(dayDir, { withFileTypes: true }).filter((d) => d.isDirectory());
      } catch {
        continue;
      }

      for (const session of sessions) {
        const sessionDir = path.join(dayDir, session.name);
        const metaDir = path.join(sessionDir, 'Metadata');
        if (!fs.existsSync(metaDir)) {
          continue;
        }
        try {
          for (const entry of fs.readdirSync(metaDir)) {
            if (!entry.toLowerCase().endsWith('.gcode')) {
              continue;
            }
            const fullPath = path.join(metaDir, entry);
            const stat = fs.statSync(fullPath);
            candidates.push({ filePath: fullPath, mtimeMs: stat.mtimeMs, sessionDir });
          }
        } catch {
          // ignore unreadable metadata directory
        }
      }
    }
  } catch {
    return [];
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates.slice(0, maxFiles);
}

function readGcodeHeaderChunk(filePath: string, maxBytes = 327680): string {
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(maxBytes);
    const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0);
    return buf.toString('utf8', 0, bytesRead);
  } finally {
    fs.closeSync(fd);
  }
}

function readGcodeTailChunk(filePath: string, maxBytes = 65536): string {
  const fd = fs.openSync(filePath, 'r');
  try {
    const stat = fs.fstatSync(fd);
    const start = Math.max(0, stat.size - maxBytes);
    const len = stat.size - start;
    if (len <= 0) {
      return '';
    }
    const buf = Buffer.alloc(len);
    const bytesRead = fs.readSync(fd, buf, 0, len, start);
    return buf.toString('utf8', 0, bytesRead);
  } finally {
    fs.closeSync(fd);
  }
}

function sumCsvNumbers(raw: string): number | undefined {
  const nums = raw
    .split(',')
    .map((s) => Number.parseFloat(s.trim()))
    .filter((n) => Number.isFinite(n) && n >= 0);
  if (nums.length === 0) {
    return undefined;
  }
  const total = nums.reduce((acc, v) => acc + v, 0);
  return total > 0 ? total : undefined;
}

function formatEstimatedTimeFromHeader(combined: string): string | undefined {
  const m = combined.match(/;\s*estimated printing time[^=]*=\s*(.+)/i);
  if (!m) {
    return undefined;
  }
  const raw = m[1].trim();
  const d = Number(raw.match(/(\d+)\s*d/i)?.[1] ?? 0);
  const h = Number(raw.match(/(\d+)\s*h/i)?.[1] ?? 0);
  const min = Number(raw.match(/(\d+)\s*m/i)?.[1] ?? 0);
  const s = Number(raw.match(/(\d+)\s*s/i)?.[1] ?? 0);
  const parts: string[] = [];
  if (d > 0) parts.push(`${d}d`);
  if (h > 0) parts.push(`${h}h`);
  if (min > 0) parts.push(`${min}m`);
  if (s > 0 && d === 0 && h === 0) parts.push(`${s}s`);
  return parts.length > 0 ? parts.join(' ') : undefined;
}

function extractFilamentStats(
  header: string,
  tail: string
): { weightGrams?: number; lengthMeters?: number; estimatedTimeText?: string; plateType?: string } {
  const combined = `${header}\n${tail}`;
  let weightGrams: number | undefined;
  let lengthMeters: number | undefined;

  const totalWeightMatch = combined.match(/;\s*total filament (?:used|weight)\s*\[g\]\s*[=:]\s*([0-9.,\s]+)/i);
  if (totalWeightMatch) {
    weightGrams = sumCsvNumbers(totalWeightMatch[1]);
  }
  if (weightGrams === undefined) {
    const weightMatch = combined.match(/;\s*filament used\s*\[g\]\s*[=:]\s*([0-9.,\s]+)/i);
    if (weightMatch) {
      weightGrams = sumCsvNumbers(weightMatch[1]);
    }
  }

  const totalLenMmMatch = combined.match(/;\s*total filament (?:used|length)\s*\[mm\]\s*[=:]\s*([0-9.,\s]+)/i);
  if (totalLenMmMatch) {
    const mm = sumCsvNumbers(totalLenMmMatch[1]);
    if (mm !== undefined) {
      lengthMeters = mm / 1000;
    }
  }
  if (lengthMeters === undefined) {
    const lenMmMatch = combined.match(/;\s*filament used\s*\[mm\]\s*[=:]\s*([0-9.,\s]+)/i);
    if (lenMmMatch) {
      const mm = sumCsvNumbers(lenMmMatch[1]);
      if (mm !== undefined) {
        lengthMeters = mm / 1000;
      }
    }
  }
  if (lengthMeters === undefined) {
    const lenMMatch = combined.match(/;\s*(?:total\s+)?filament (?:used|length)\s*\[m\]\s*[=:]\s*([0-9.,\s]+)/i);
    if (lenMMatch) {
      lengthMeters = sumCsvNumbers(lenMMatch[1]);
    }
  }

  const estimatedTimeText = formatEstimatedTimeFromHeader(combined);

  let plateType: string | undefined;
  const plateMatch = combined.match(/;\s*curr_bed_type\s*=\s*(.+)/i);
  if (plateMatch && plateMatch[1].trim()) {
    plateType = plateMatch[1].trim();
  }

  return {
    weightGrams: weightGrams !== undefined ? Math.round(weightGrams * 100) / 100 : undefined,
    lengthMeters: lengthMeters !== undefined ? Math.round(lengthMeters * 100) / 100 : undefined,
    estimatedTimeText,
    plateType,
  };
}

function extractLargestPngThumbnail(header: string, mtimeMs: number): ExtractedThumb | null {
  const regex = /;\s*thumbnail begin\s+(\d+)x(\d+)\s+\d+\r?\n([\s\S]*?);\s*thumbnail end/gi;
  let best: ExtractedThumb | null = null;
  let match: RegExpExecArray | null = regex.exec(header);

  while (match !== null) {
    const width = Number.parseInt(match[1], 10);
    const height = Number.parseInt(match[2], 10);
    const rawBody = match[3]
      .split(/\r?\n/)
      .map((line) => line.replace(/^;\s*/, '').trim())
      .join('');

    if (width > 0 && height > 0 && rawBody.length > 64) {
      if (!best || width * height > best.width * best.height) {
        best = { width, height, base64: rawBody, mtimeMs };
      }
    }
    match = regex.exec(header);
  }

  return best;
}

function buildCompactTimeToken(header: string): string | null {
  const m = header.match(/;\s*estimated printing time[^=]*=\s*(.+)/i);
  if (!m) {
    return null;
  }
  const raw = m[1].trim();
  const d = raw.match(/(\d+)\s*d/i)?.[1];
  const h = raw.match(/(\d+)\s*h/i)?.[1];
  const min = raw.match(/(\d+)\s*m/i)?.[1];
  const s = raw.match(/(\d+)\s*s/i)?.[1];
  let out = '';
  if (d && Number(d) > 0) out += `${Number(d)}d`;
  if (h && Number(h) > 0) out += `${Number(h)}h`;
  if (min && Number(min) > 0) out += `${Number(min)}m`;
  if (s && Number(s) > 0 && !d && !h) out += `${Number(s)}s`;
  return out || null;
}

function getSessionModelNames(sessionDir: string): string[] {
  const objDir = path.join(sessionDir, '3D', 'Objects');
  if (!fs.existsSync(objDir)) {
    return [];
  }
  try {
    return fs
      .readdirSync(objDir)
      .filter((f) => f.toLowerCase().endsWith('.model'))
      .map((f) => f.replace(/_\d+\.model$/i, '').replace(/\.model$/i, '').trim().toLowerCase())
      .filter((n) => n.length >= 3);
  } catch {
    return [];
  }
}

function findOrcaHdThumbnail(jobName: string, totalLayers: number): ExtractedThumb | null {
  const candidates = collectRecentOrcaTempGcodes(12);
  if (candidates.length === 0) {
    return null;
  }

  const jobLower = jobName.toLowerCase();
  let bestScore = 0;
  let bestCandidate: { cand: HdThumbCandidate; header: string; thumb: ExtractedThumb | null } | null = null;

  for (const cand of candidates) {
    let header = '';
    try {
      header = readGcodeHeaderChunk(cand.filePath);
    } catch {
      continue;
    }

    let score = 0;
    const timeToken = buildCompactTimeToken(header);
    if (timeToken && jobLower.includes(timeToken.toLowerCase())) {
      score += 5;
    }

    const layerMatch = header.match(/;\s*total layer number:\s*(\d+)/i);
    const fileLayers = layerMatch ? Number.parseInt(layerMatch[1], 10) : 0;
    if (totalLayers > 0 && fileLayers === totalLayers) {
      score += 4;
    }

    const modelNames = getSessionModelNames(cand.sessionDir);
    if (modelNames.some((name) => jobLower.includes(name))) {
      score += 3;
    }

    if (score < 3 || score <= bestScore) {
      continue;
    }

    const rawThumb = extractLargestPngThumbnail(header, cand.mtimeMs);
    const hdThumb = rawThumb && (rawThumb.width > 110 || rawThumb.height > 110) ? rawThumb : null;
    bestScore = score;
    bestCandidate = { cand, header, thumb: hdThumb };
  }

  if (!bestCandidate) {
    return null;
  }

  let tail = '';
  try {
    tail = readGcodeTailChunk(bestCandidate.cand.filePath);
  } catch {
    // Non-fatal tail read error
  }
  const { weightGrams, lengthMeters, estimatedTimeText, plateType } = extractFilamentStats(bestCandidate.header, tail);

  if (!bestCandidate.thumb && weightGrams === undefined && lengthMeters === undefined && !estimatedTimeText && !plateType) {
    return null;
  }

  // Require at least one strong signal (time match, layer match, or model name match)
  return {
    width: bestCandidate.thumb?.width ?? 0,
    height: bestCandidate.thumb?.height ?? 0,
    base64: bestCandidate.thumb?.base64 ?? '',
    mtimeMs: bestCandidate.cand.mtimeMs,
    weightGrams,
    lengthMeters,
    estimatedTimeText,
    plateType,
  };
}

// ---------------------------------------------------------------------------
// Always-on-Top Floating Camera Picture-in-Picture (PiP) Window
// ---------------------------------------------------------------------------

interface PipBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

let cameraPipWindow: BrowserWindow | null = null;
let cameraPipPinned = true;
let cameraPipLifecycleRegistered = false;

function getCameraPipBoundsPath(): string {
  return path.join(app.getPath('userData'), 'camera-pip-bounds.json');
}

function loadCameraPipBounds(): PipBounds {
  const workArea = screen.getPrimaryDisplay().workArea;
  const fallback: PipBounds = {
    width: 420,
    height: 270,
    x: Math.round(workArea.x + workArea.width - 444),
    y: Math.round(workArea.y + workArea.height - 294),
  };

  try {
    const raw = fs.readFileSync(getCameraPipBoundsPath(), 'utf8');
    const parsed = JSON.parse(raw) as Partial<PipBounds>;
    const width = typeof parsed.width === 'number' && parsed.width >= 240 ? Math.round(parsed.width) : fallback.width;
    const height = typeof parsed.height === 'number' && parsed.height >= 150 ? Math.round(parsed.height) : fallback.height;
    const x = typeof parsed.x === 'number' && Number.isFinite(parsed.x) ? Math.round(parsed.x) : fallback.x;
    const y = typeof parsed.y === 'number' && Number.isFinite(parsed.y) ? Math.round(parsed.y) : fallback.y;

    // Ensure saved position is still visible on a connected display
    const display = screen.getDisplayMatching({ x, y, width, height });
    const wa = display.workArea;
    const clampedX = Math.min(Math.max(x, wa.x), Math.max(wa.x, wa.x + wa.width - Math.min(width, wa.width)));
    const clampedY = Math.min(Math.max(y, wa.y), Math.max(wa.y, wa.y + wa.height - Math.min(height, wa.height)));
    return { x: clampedX, y: clampedY, width, height };
  } catch {
    return fallback;
  }
}

function saveCameraPipBounds(win: BrowserWindow): void {
  try {
    if (win.isDestroyed()) {
      return;
    }
    const b = win.getBounds();
    const filePath = getCameraPipBoundsPath();
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, `${JSON.stringify({ x: b.x, y: b.y, width: b.width, height: b.height })}\n`, 'utf8');
  } catch {
    // Non-fatal bounds save error
  }
}

function isCameraPipOpen(): boolean {
  return Boolean(cameraPipWindow && !cameraPipWindow.isDestroyed());
}

function closeCameraPipWindow(): void {
  if (cameraPipWindow && !cameraPipWindow.isDestroyed()) {
    saveCameraPipBounds(cameraPipWindow);
    cameraPipWindow.close();
  }
  cameraPipWindow = null;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildCameraPipHtml(options: {
  title: string;
  apiUrl: string;
  streamName: string;
  streamType: 'mjpeg' | 'rtsp';
  mode: string;
}): string {
  const safeTitle = escapeHtml(options.title);
  const encodedStream = encodeURIComponent(options.streamName);
  const encodedMode = encodeURIComponent(options.mode || 'webrtc,mse,mjpeg');
  const mjpegUrl = `${options.apiUrl}/api/stream.mjpeg?src=${encodedStream}`;
  const iframeUrl = `${options.apiUrl}/stream.html?src=${encodedStream}&mode=${encodedMode}`;
  const isMjpeg = options.streamType === 'mjpeg';

  const mediaMarkup = isMjpeg
    ? `<img id="pip-media" class="pip-media contain" src="${escapeHtml(mjpegUrl)}" alt="Camera stream" draggable="false" />`
    : `<iframe id="pip-media" class="pip-media" src="${escapeHtml(iframeUrl)}" allow="autoplay"></iframe>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<title>${safeTitle} — Camera PiP</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; user-select: none; }
  html, body {
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: #050a0c;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    color: #e6f2f2;
  }
  .pip-frame {
    position: relative;
    width: 100%;
    height: 100%;
    border: 1px solid rgba(255, 255, 255, 0.18);
    overflow: hidden;
    -webkit-app-region: drag;
  }
  .pip-media {
    width: 100%;
    height: 100%;
    display: block;
    border: none;
    pointer-events: none;
    background: #000;
  }
  .pip-media.contain { object-fit: contain; }
  .pip-media.cover { object-fit: cover; }
  .pip-overlay {
    position: absolute;
    top: 0;
    left: 0;
    right: 0;
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 6px 8px;
    background: linear-gradient(180deg, rgba(0, 0, 0, 0.78) 0%, rgba(0, 0, 0, 0) 100%);
    opacity: 0;
    transition: opacity 0.16s ease;
  }
  .pip-frame:hover .pip-overlay { opacity: 1; }
  .pip-title {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.02em;
    text-shadow: 0 1px 3px rgba(0, 0, 0, 0.9);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .pip-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: #00e676;
    box-shadow: 0 0 6px #00e676;
    flex-shrink: 0;
  }
  .pip-controls {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    -webkit-app-region: no-drag;
  }
  .pip-btn {
    border: 1px solid rgba(255, 255, 255, 0.22);
    background: rgba(15, 24, 28, 0.72);
    color: #e6f2f2;
    font-size: 11px;
    font-weight: 600;
    padding: 3px 7px;
    border-radius: 4px;
    cursor: pointer;
    line-height: 1.2;
    transition: background 0.14s ease, border-color 0.14s ease;
  }
  .pip-btn:hover { background: rgba(38, 60, 68, 0.92); }
  .pip-btn.active {
    background: rgba(0, 150, 136, 0.78);
    border-color: rgba(0, 229, 200, 0.75);
  }
  .pip-btn.close:hover {
    background: rgba(220, 53, 69, 0.88);
    border-color: rgba(255, 110, 125, 0.85);
  }
  .pip-status {
    position: absolute;
    inset: 0;
    display: none;
    align-items: center;
    justify-content: center;
    font-size: 12px;
    color: rgba(255, 255, 255, 0.75);
    background: rgba(0, 0, 0, 0.55);
    pointer-events: none;
  }
  .pip-status.visible { display: flex; }
</style>
</head>
<body>
  <div class="pip-frame">
    ${mediaMarkup}
    <div id="pip-status" class="pip-status">Reconnecting camera...</div>
    <div class="pip-overlay">
      <div class="pip-title"><span class="pip-dot"></span><span>${safeTitle}</span></div>
      <div class="pip-controls">
        <button id="btn-pin" class="pip-btn active" type="button" title="Toggle Always on Top">Pin</button>
        ${isMjpeg ? '<button id="btn-fit" class="pip-btn" type="button" title="Toggle Fit / Fill">Fill</button>' : ''}
        <button id="btn-close" class="pip-btn close" type="button" title="Close PiP (Esc)">&times;</button>
      </div>
    </div>
  </div>
  <script>
    (function () {
      var pinned = true;
      var cover = false;
      var pinBtn = document.getElementById('btn-pin');
      var fitBtn = document.getElementById('btn-fit');
      var closeBtn = document.getElementById('btn-close');
      var media = document.getElementById('pip-media');
      var statusEl = document.getElementById('pip-status');

      if (pinBtn) {
        pinBtn.addEventListener('click', function () {
          pinned = !pinned;
          pinBtn.classList.toggle('active', pinned);
          pinBtn.textContent = pinned ? 'Pin' : 'Unpinned';
          document.title = 'pip:pin:' + (pinned ? '1' : '0') + ':' + Date.now();
        });
      }

      if (fitBtn && media) {
        fitBtn.addEventListener('click', function () {
          cover = !cover;
          media.classList.toggle('cover', cover);
          media.classList.toggle('contain', !cover);
          fitBtn.classList.toggle('active', cover);
          fitBtn.textContent = cover ? 'Fit' : 'Fill';
        });
      }

      if (closeBtn) {
        closeBtn.addEventListener('click', function () {
          window.close();
        });
      }

      document.addEventListener('keydown', function (e) {
        if (e.key === 'Escape') {
          window.close();
        }
      });

      if (media && media.tagName === 'IMG') {
        var baseUrl = ${JSON.stringify(mjpegUrl)};
        var retryTimer = null;
        media.addEventListener('load', function () {
          if (statusEl) statusEl.classList.remove('visible');
        });
        media.addEventListener('error', function () {
          if (statusEl) statusEl.classList.add('visible');
          if (retryTimer) clearTimeout(retryTimer);
          retryTimer = setTimeout(function () {
            media.src = baseUrl + '&t=' + Date.now();
          }, 3000);
        });
      }
    })();
  </script>
</body>
</html>`;
}

async function openCameraPipWindow(
  deps: RouteDependencies,
  contextId?: string
): Promise<{ success: boolean; error?: string }> {
  const targetContextId = contextId || deps.contextManager.getActiveContextId();
  if (!targetContextId) {
    return { success: false, error: 'No active printer connected' };
  }

  const context = deps.contextManager.getContext(targetContextId);
  const backend = deps.backendManager.getBackendForContext(targetContextId);
  if (!context || !backend) {
    return { success: false, error: 'Printer backend is not ready' };
  }

  const cameraConfig = resolveCameraConfig({
    printerIpAddress: context.printerDetails.IPAddress,
    printerFeatures: backend.getBackendStatus().features,
    userConfig: getCameraUserConfig(targetContextId),
  });
  if (!cameraConfig.isAvailable || !cameraConfig.streamUrl || !cameraConfig.streamType) {
    return { success: false, error: 'Camera is not available on the active printer' };
  }

  const ensured = await resolveAndEnsureCameraStream({
    contextId: targetContextId,
    printerIpAddress: context.printerDetails.IPAddress,
    printerFeatures: backend.getBackendStatus().features,
    userConfig: getCameraUserConfig(targetContextId),
    go2rtcService: getGo2rtcService(),
  });
  if (!ensured) {
    return { success: false, error: 'Could not start camera stream for PiP' };
  }

  const apiUrl = getGo2rtcBinaryManager().getApiUrl();
  const title = context.printerDetails.Name || 'Printer';
  const html = buildCameraPipHtml({
    title,
    apiUrl,
    streamName: ensured.streamConfig.streamName,
    streamType: ensured.cameraConfig.streamType ?? 'mjpeg',
    mode: ensured.streamConfig.mode || 'mjpeg',
  });

  if (isCameraPipOpen() && cameraPipWindow) {
    cameraPipWindow.show();
    cameraPipWindow.focus();
    return { success: true };
  }

  const bounds = loadCameraPipBounds();
  cameraPipPinned = true;

  const win = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    minWidth: 240,
    minHeight: 150,
    frame: false,
    resizable: true,
    minimizable: false,
    maximizable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    autoHideMenuBar: true,
    backgroundColor: '#050a0c',
    title: `${title} — Camera PiP`,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      backgroundThrottling: false,
    },
  });

  win.setAlwaysOnTop(true, 'floating');
  cameraPipWindow = win;

  let saveTimer: NodeJS.Timeout | null = null;
  const scheduleBoundsSave = (): void => {
    if (saveTimer) {
      clearTimeout(saveTimer);
    }
    saveTimer = setTimeout(() => {
      saveCameraPipBounds(win);
    }, 300);
  };

  win.on('move', scheduleBoundsSave);
  win.on('resize', scheduleBoundsSave);

  win.on('page-title-updated', (event, newTitle) => {
    if (newTitle.startsWith('pip:pin:')) {
      event.preventDefault();
      const shouldPin = newTitle.startsWith('pip:pin:1');
      cameraPipPinned = shouldPin;
      if (!win.isDestroyed()) {
        win.setAlwaysOnTop(shouldPin, 'floating');
      }
    }
  });

  win.on('closed', () => {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    if (cameraPipWindow === win) {
      cameraPipWindow = null;
    }
  });

  await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  return { success: true };
}

function registerCameraPipLifecycle(deps: RouteDependencies): void {
  if (cameraPipLifecycleRegistered) {
    return;
  }
  cameraPipLifecycleRegistered = true;

  getTrayService().setCameraPipHandler(() => {
    if (isCameraPipOpen()) {
      closeCameraPipWindow();
    } else {
      void openCameraPipWindow(deps);
    }
  });

  app.on('before-quit', () => {
    closeCameraPipWindow();
  });
}
