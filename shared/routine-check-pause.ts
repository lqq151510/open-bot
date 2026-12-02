export type RoutineCheckPauseCode = "routines.server.checkSetupIncomplete" | "routines.server.checkUnreadDay";

export function isRoutineCheckPause(code: unknown): code is RoutineCheckPauseCode {
  return code === "routines.server.checkSetupIncomplete" || code === "routines.server.checkUnreadDay";
}
