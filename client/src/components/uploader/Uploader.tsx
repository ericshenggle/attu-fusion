import { FC, useContext, useRef } from 'react';
import { rootContext } from '@/context';
import CustomButton from '../customButton/CustomButton';
import type { UploaderProps } from './Types';

const Uploader: FC<UploaderProps> = ({
  label,
  accept,
  btnClass = '',
  disabled = false,
  disableTooltip = '',
  maxSize,
  overSizeWarning = '',
  handleUploadFileChange,
  setFileName,
}) => {
  const inputRef = useRef<HTMLInputElement>(null);
  const { openSnackBar } = useContext(rootContext);

  const handleUpload = () => {
    const uploader = inputRef.current;
    if (!uploader) return;

    uploader.onchange = () => {
      const file = uploader.files?.[0];
      uploader.value = '';
      if (!file) return;

      if (maxSize && file.size > maxSize) {
        openSnackBar(overSizeWarning, 'error');
        return;
      }

      setFileName(file.name || 'file');
      handleUploadFileChange(file, uploader);
    };
    uploader.click();
  };

  return (
    <section>
      <CustomButton
        variant="contained"
        className={btnClass}
        onClick={handleUpload}
        disabled={disabled}
        tooltip={disabled ? disableTooltip : ''}
      >
        {label}
      </CustomButton>
      <input
        ref={inputRef}
        id="fileId"
        type="file"
        accept={accept}
        style={{ display: 'none' }}
      />
    </section>
  );
};

export default Uploader;
