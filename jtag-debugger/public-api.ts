/** The module's public surface (re-exported by `index.ts`): the pieces tests and other callers import by name. */
export { cleanupDebugger, cleanupReportLine } from './cleanup.ts'
export { parseEstablished, parseListening } from './procs.ts'
export type { CleanupReport } from './cleanup.ts'

export { parseTargets, sendKeys, shellCommand, shellHost, shellRun, sshRun, tcl, useControl, DEFAULT_TIMEOUT } from './shell.ts'
export type { Snapshot, SnapshotOptions } from './shell.ts'
export {
  DEFAULT_OPENOCD_LOG, DEFAULT_BRINGUP, bringupOpenocd, configFilesOf, coresSets, diagnoseGdbOutput, diagnoseLog,
  gdbConnected, killLeftoverGdb, killTmuxServer, logVerdict, missingOpenocdConfigs, openocdArgv, openocdCommand,
  openocdConfigFiles, openocdConfigPath, openocdLogPath, openocdLogTail, openocdPorts, openocdSetsOf, shellWords,
  stopOpenocd, summarizeLog, waitForGdb, writeOpenocdConfig, POWER_CYCLE_ADVICE,
} from './openocd.ts'
export {
  MAX_RECONNECT_DELAY_MS, RECONNECT, RECONNECT_STOPPED_ADVICE, lostNotice, nextReconnect, reconnectStopped,
} from './reconnect.ts'
export type { LostState, ReconnectPolicy } from './reconnect.ts'
export type { BringupTimings } from './openocd.ts'
export type { HostSetting, JtagReconnect, JtagSettings, JtagTimings } from './settings.ts'
export { addressOk } from './settings.ts'
export {
  BUILTIN_PROFILES, SCENARIOS, TOPOLOGY_CHOICES, VIRT2PHYS_MODES, MEM_ACCESS_MODES, DEFAULT_COMMAND_TIMEOUT_SEC,
  RELAXED_COMMAND_TIMEOUT_SEC, HALTED_HINT, applyOverride, customTopologySets, describeSettings, describeTopology,
  normalizeOverride, parseTimeoutSec, replaceConfig, scenarioOf, targetStateOf, topologySets,
} from './profiles.ts'
export type { HostOverride, Profile, ScenarioDef, Virt2PhysMode, MemAccessMode } from './profiles.ts'
export { ERROR_SHEET, diagnoseSummary, filterBenignLines, isBenignLine, isSlowDmi, logErrors, matchErrors } from './diagnose.ts'
export type { DiagnosisSummary, ErrorSheetEntry } from './diagnose.ts'
export { dumpFromText, dumpToText, dumpWords, dumpZipEntries, makeZip, compareSnapshots, diffWords, parseWords, segmentedDump, segmentCommand } from './dump.ts'
export type { DumpResult, DumpDiff } from './dump.ts'
export { readOverride, writeOverride, clearOverride, readProfiles, saveProfile, deleteProfile, listSnapshots, readSnapshotByName, saveSnapshot, deleteSnapshot } from './store.ts'
export type { StoredSnapshot } from './store.ts'
export { resetOf, startConnectedWith } from './reset.ts'

