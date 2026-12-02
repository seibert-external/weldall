import { ThemeLogo } from "./theme-logo";

export function WeldallLogo({ className = "" }: { className?: string }) {
  return (
    <ThemeLogo
      lightUrl="/assets/images/weldall-logo.svg"
      darkUrl="/assets/images/weldall-logo-on-dark.svg"
      alt="Weldall"
      width={638}
      height={87}
      className={className}
    />
  );
}

export function WeldallMark({ className = "" }: { className?: string }) {
  return (
    <ThemeLogo
      lightUrl="/assets/images/weldall-mark.svg"
      darkUrl="/assets/images/weldall-mark-on-dark.svg"
      alt="Weldall"
      width={213}
      height={85}
      className={className}
    />
  );
}
