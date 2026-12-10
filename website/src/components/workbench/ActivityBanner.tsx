import type { ActivityState } from './demoData';

interface ActivityBannerProps {
  activity: ActivityState | null;
}

export function ActivityBanner({ activity }: ActivityBannerProps) {
  if (!activity) return null;
  const progress = activity.total > 0
    ? Math.min(100, Math.round((activity.progress / activity.total) * 100))
    : 0;

  return (
    <div className="wb-activity" aria-live="polite">
      <div className="wb-activity-title">
        <span className={`wb-activity-dot${activity.paused ? ' is-paused' : ''}`} aria-hidden="true" />
        <span className="wb-activity-label">{activity.title}</span>
        <span className="wb-activity-count">
          {activity.countLabel ?? `${activity.progress}/${activity.total}`}
        </span>
      </div>
      <div
        className="wb-progress"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={activity.total}
        aria-valuenow={activity.progress}
        aria-label="任务处理进度"
      >
        <div className="wb-progress-bar" style={{ width: `${progress}%` }} />
      </div>
    </div>
  );
}
