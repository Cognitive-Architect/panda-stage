/**
 * The desktop workbench is the only product shell. `landscape` remains as the
 * presentation hint for the embedded right inspector; `portrait`/`desktop`
 * stay in the type for existing callers that still narrow on it.
 */
export type EditorShellLayoutMode = 'desktop' | 'landscape' | 'portrait';
