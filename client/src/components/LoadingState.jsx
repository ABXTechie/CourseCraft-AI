// Loading indicator with an optional skeleton that hints at the shape of the
// content on its way (a lesson body), so the wait feels shorter.
const SKELETON_WIDTHS = [92, 100, 96, 68, 0, 100, 88, 94, 54];

export default function LoadingState({ title = "Loading…", message, skeleton = false }) {
  return (
    <div className="loading-state" role="status" aria-live="polite">
      <div className="loading-head">
        <span className="spinner spinner-accent" aria-hidden="true" />
        <div>
          <p className="loading-title">{title}</p>
          {message && <p className="loading-message">{message}</p>}
        </div>
      </div>
      {skeleton && (
        <div className="skeleton" aria-hidden="true">
          {SKELETON_WIDTHS.map((width, i) =>
            width === 0 ? (
              <span key={i} className="skeleton-gap" />
            ) : (
              <span key={i} className="skeleton-line" style={{ width: `${width}%` }} />
            )
          )}
        </div>
      )}
    </div>
  );
}
