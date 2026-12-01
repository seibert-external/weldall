import { WeldallMark } from "./weldall-logo";

export function WeldallLoader() {
  return (
    <section
      className="flex min-h-[24rem] w-full flex-col items-center justify-center gap-4"
      aria-busy="true"
      aria-live="polite"
    >
      <WeldallMark className="h-auto w-24 animate-pulse motion-reduce:animate-none" />
      <p className="text-xs tracking-[0.025em] text-[var(--color-text-secondary)]">
        Pulling data from space
      </p>
    </section>
  );
}
