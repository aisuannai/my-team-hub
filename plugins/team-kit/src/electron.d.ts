// Electron is provided by the desktop host at runtime; only the API this plugin uses is declared here.
declare module "electron" {
  export const dialog: {
    showOpenDialog(options: {
      properties?: ReadonlyArray<"openDirectory" | "openFile" | "multiSelections">
    }): Promise<{ canceled: boolean; filePaths: string[] }>
  }
}
