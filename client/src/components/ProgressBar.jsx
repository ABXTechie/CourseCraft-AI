// Accessible progress bar: screen readers get the numbers via aria-value*.
export default function ProgressBar({ value, max, label, showCount = true, size = "md" }) {
  const percent = max > 0 ? Math.round((value / max) * 100) : 0;

  return (
    <div className={`progress progress-${size}`}>
      {label && (
        <div className="progress-head">
          <span>{label}</span>
          {showCount && (
            <span className="progress-count">
              {value}/{max}
            </span>
          )}
        </div>
      )}
      <div
        className="progress-track"
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={max}
        aria-valuenow={value}
      >
        <div className="progress-fill" style={{ width: `${percent}%` }} />
      </div>
    </div>
  );
}
