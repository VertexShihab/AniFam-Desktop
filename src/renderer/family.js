// Family mode — hide hentai/porn titles, keep everything else.
//
// Classification uses only real API fields, probed live 2026-12-20:
//   - /genres lists 66 genres including "Hentai" and "Erotica" (slugs
//     hentai / erotica); detail records carry genres[] with those slugs.
//   - List items (home/search/browse) carry `rating` but no genres.
//     Ratings seen: G, PG, PG-13, R, R+, Rx. Rx is the hentai rating
//     (3 of 4 hentai-genre titles; the 4th is R+), and every
//     erotica-genre title probed is R+. R is violence/profanity and
//     R+ also covers action/fight titles (e.g. Angel Sanctuary R+,
//     genres action/drama/...) — so R and R+ must NOT be hidden by
//     rating alone, or 18+ action would vanish with the porn.
// Rule: hide when rating is Rx, or when genres include hentai/erotica.
// An R+ list item with no genre data is checked against its detail
// record (genres[]) before it is allowed to stay; the verdict is
// cached per session. Ecchi is suggestive, not porn, and stays.

export const FAMILY_MODE_KEY = "anifam.family-mode";

/* Default ON: only an explicit "0" (the user turned it off in
   Settings) disables it. A fresh install, or storage that cannot be
   read, gets the filter. */
export const isFamilyMode = () => {
  try {
    return localStorage.getItem(FAMILY_MODE_KEY) !== "0";
  } catch {
    return true;
  }
};

const BLOCKED_GENRES = new Set(["hentai", "erotica"]);

export const isBlockedGenre = (genre) =>
  !!genre && BLOCKED_GENRES.has(String(genre.slug || genre.name || "").toLowerCase());

/** Sync verdict from the fields already in hand. */
export function isAdultTitle(item) {
  if (!item) return false;
  if (String(item.rating || "").toLowerCase() === "rx") return true;
  return (item.genres || []).some(isBlockedGenre);
}

/** Needs a detail check: family mode on, not already blocked, R+
    (the only rating hentai/erotica hide under besides Rx), and no
    genre data in hand to clear it. */
export function needsFamilyCheck(item) {
  return (
    isFamilyMode() &&
    !!item?.id &&
    !isAdultTitle(item) &&
    String(item.rating || "").toLowerCase() === "r+" &&
    !(item.genres || []).length
  );
}

/** Drop sync-blocked titles from a catalogue list (no-op when off). */
export function familyFilter(items) {
  const list = items || [];
  return isFamilyMode() ? list.filter((it) => !isAdultTitle(it)) : list;
}

const verdicts = new Map();

/** Async verdict for an R+ item: fetch its detail genres once per
    session. A failed fetch keeps the title (never hide on no data —
    that would take action titles down with a network hiccup). */
export function familyVerdict(item, getAnime) {
  if (!verdicts.has(item.id)) {
    verdicts.set(
      item.id,
      Promise.resolve()
        .then(() => getAnime(item.id))
        .then((d) => isAdultTitle(d?.anime || d))
        .catch(() => false)
    );
  }
  return verdicts.get(item.id);
}
