/**
 * The file type icon of a file name (FileTypeManager icons), with the codicons the Git Log's
 * changes trees use for the same types (getFileIcon there).
 */
export function fileTypeCodicon(name: string): string {
  switch (name.split(".").pop()?.toLowerCase()) {
    case "ts":
    case "tsx":
      return "symbol-class";
    case "js":
    case "jsx":
      return "symbol-method";
    case "json":
      return "symbol-key";
    case "md":
      return "markdown";
    case "css":
    case "scss":
      return "symbol-color";
    case "html":
      return "code";
    case "svg":
      return "symbol-file";
    case "yaml":
    case "yml":
      return "settings-gear";
    default:
      return "file";
  }
}
