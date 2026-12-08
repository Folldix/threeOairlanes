import { useEffect, useState } from "react";

export type Route = "/" | "/editor" | "/results" | "/server" | "/desktop";
export const ROUTES: { path: Route; label: string }[] = [
  { path: "/", label: "Старт" },
  { path: "/editor", label: "Редактор" },
  { path: "/results", label: "Результати" },
  { path: "/server", label: "Сервер" },
  { path: "/desktop", label: "Десктоп" },
];

const parse = (): Route => {
  const p = window.location.hash.replace(/^#/, "") || "/";
  return (ROUTES.find((r) => r.path === p)?.path ?? "/") as Route;
};

/** Мінімальний hash-роутер (без залежностей): `#/editor` тощо. */
export function useRoute(): Route {
  const [route, setRoute] = useState<Route>(parse);
  useEffect(() => {
    const on = () => setRoute(parse());
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  return route;
}

export const navigate = (to: Route): void => {
  window.location.hash = to;
};
