// Electron is provided by the desktop host at runtime; only the API this plugin uses is declared here.
declare module "electron" {
  export const dialog: {
    showOpenDialog(options: {
      properties?: ReadonlyArray<"openDirectory" | "openFile" | "multiSelections">
    }): Promise<{ canceled: boolean; filePaths: string[] }>
  }
  export const shell: {
    /** Opens a file in the system default program. Resolves with an error message, or "" on success. */
    openPath(path: string): Promise<string>
  }
}
