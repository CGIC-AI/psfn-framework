import { MessageCircle, UserRound } from 'lucide-react';
import type { ReactNode } from 'react';

export type CompanionView = 'thread' | 'avatar';

export function CompanionViewLayout({
  activeView,
  avatar,
  onViewChange,
  thread,
}: {
  activeView: CompanionView;
  avatar: ReactNode;
  onViewChange: (view: CompanionView) => void;
  thread: ReactNode;
}) {
  return (
    <>
      <nav className="companion-view-switcher" aria-label="Companion view">
        <button
          type="button"
          className={activeView === 'thread' ? 'active' : ''}
          aria-label="Thread"
          title="Thread"
          aria-pressed={activeView === 'thread'}
          onClick={() => onViewChange('thread')}
        >
          <MessageCircle aria-hidden />
        </button>
        <button
          type="button"
          className={activeView === 'avatar' ? 'active' : ''}
          aria-label="Avatar"
          title="Avatar"
          aria-pressed={activeView === 'avatar'}
          onClick={() => onViewChange('avatar')}
        >
          <UserRound aria-hidden />
        </button>
      </nav>
      <div
        className="companion-view-surface thread-surface"
        data-companion-view="thread"
        hidden={activeView !== 'thread'}
      >
        {thread}
      </div>
      <div
        className="companion-view-surface avatar-surface"
        data-companion-view="avatar"
        hidden={activeView !== 'avatar'}
      >
        {avatar}
      </div>
    </>
  );
}
