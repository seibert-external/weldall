/** The "Back to … overview" link at the top of a detail page. */
export function BackLink({ href, label }: { href: string; label: string }) {
  return (
    <a className="skill-detail-back" href={href}>
      <svg
        aria-hidden="true"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M19 12H5M12 19l-7-7 7-7" />
      </svg>
      {label}
    </a>
  );
}
