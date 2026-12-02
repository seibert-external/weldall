import type { CliLogoUrls } from "@/server/branding";
import { ThemeLogo } from "./theme-logo";
import { WeldallLogo, WeldallMark } from "./weldall-logo";

export function DirectoryHeader({
  children,
  logoUrls,
}: {
  children: React.ReactNode;
  logoUrls: CliLogoUrls;
}) {
  return (
    <header className="directory-header">
      <a
        className="directory-brand"
        data-fallback={logoUrls.light ? undefined : ""}
        href="/"
        aria-label="Skill directory home"
      >
        {logoUrls.light ? (
          <ThemeLogo
            lightUrl={logoUrls.light}
            darkUrl={logoUrls.dark}
            alt="Company logo"
            width={958}
            height={245}
          />
        ) : (
          <>
            <span className="directory-brand-full">
              <WeldallLogo />
            </span>
            <span className="directory-brand-mark">
              <WeldallMark />
            </span>
          </>
        )}
      </a>
      <div className="directory-header-actions">{children}</div>
    </header>
  );
}
