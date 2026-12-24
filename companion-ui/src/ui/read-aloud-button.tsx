import { Volume2, VolumeX } from 'lucide-react';

/** The one switch for hearing every reply, in the chat and in front of her. */
export function ReadAloudButton({ on, onToggle, className = '' }: {
  on: boolean;
  onToggle: () => void;
  className?: string;
}) {
  return (
    <button
      type="button"
      className={`${className} ${on ? 'active' : ''}`.trim()}
      aria-pressed={on}
      aria-label="Read replies aloud"
      title="Read replies aloud"
      onClick={onToggle}
    >
      {on ? <Volume2 aria-hidden /> : <VolumeX aria-hidden />}
    </button>
  );
}
