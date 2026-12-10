export interface UploaderProps {
  label: string;
  accept: string;
  btnClass?: string;
  disabled?: boolean;
  disableTooltip?: string;
  // unit should be byte
  maxSize?: number;
  // snackbar warning when uploaded data exceeds the limit
  overSizeWarning?: string;
  setFileName: (fileName: string) => void;
  // Pass the file without reading its contents in the browser.
  handleUploadFileChange: (file: File, uploader: HTMLInputElement) => void;
}
