import React from "react";

const paths = {
  plus: "M12 5v14M5 12h14",
  send: "M12 19V5m-6 6 6-6 6 6",
  voice: "M3 10v4m4-8v12m5-15v18m5-15v12m4-8v4",
  stop: "M7 7h10v10H7z",
  chat: "M20 11a8 8 0 0 1-8 8H6l-4 3 1.4-6A8 8 0 1 1 20 11Z",
  menu: "M3 5h18v14H3zM9 5v14",
  quote: "M4 17l5-6 4 3 7-9m-5 0h5v5",
  calendar: "M4 6h16v14H4zM8 3v5m8-5v5M4 11h16",
  payments: "M4 6h16v12H4zM4 10h16m-12 5h3",
  chevron: "m8 10 4 4 4-4",
  trace: "M2 12h5l3-8 4 16 3-8h5",
  code: "m8 7-5 5 5 5m8-10 5 5-5 5m-3-14-2 18",
  close: "m6 6 12 12M18 6 6 18",
  document: "M5 3h9l5 5v13H5zM14 3v6h5m-11 4h8m-8 4h6",
  arrow: "M5 12h14m-6-6 6 6-6 6",
  lock: "M5 10h14v11H5zM8 10V7a4 4 0 0 1 8 0v3",
};
export type IconName = keyof typeof paths;
export function Icon({ name, size = 18 }: { name: IconName; size?: number }) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[name]} />
    </svg>
  );
}
export function Mark({ large = false }: { large?: boolean }) {
  return (
    <span aria-hidden="true" className={"mark" + (large ? " large" : "")}>
      <i />
      <i />
      <i />
      <i />
      <i />
    </span>
  );
}
