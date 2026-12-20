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
// Rule: hide when rating is Rx, or when genres include hentai/erotica,
// or when the title itself carries an adult sex phrase (below).
// An R+ list item with no genre data is checked against its detail
// record (genres[]) before it is allowed to stay; the verdict is
// cached per session. Ecchi is suggestive, not porn, and stays.

export const FAMILY_MODE_KEY = "anifam.family-mode";

export const FAMILY_BLOCK_MESSAGE =
  "Family mode is on — this title is hidden. Turn Family mode off in Settings to play it.";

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

/* Adult sex phrases in the title itself. Some porn titles slip past
   the genre/rating tags but say it in the name ("Sex Slave ...",
   "... Sexual ...", "Sexfriend ..."). A standalone sex/sexual word
   blocks — with one legit exception carved out first: "Sex
   Education" is a real, non-porn title and stays visible (its genre
   and rating still apply as usual; only the phrase rule spares it).
   "Sexy" does not match (suggestive, like ecchi, and legit titles
   use it), and word boundaries keep "Sextet"/"Middlesex" safe. */
const LEGIT_SEX_PHRASES = /\bsex\s+education\b/g;
const ADULT_SEX_PHRASE =
  /\bsex\b|\bsexual(?:ly)?\b|\bsex\s?friends?\b|\bsexaholics?\b|\bsexcapades?\b/;

export function hasAdultSexPhrase(item) {
  const titles = [item?.title, item?.title_romaji, item?.name, item?.animeTitle]
    .filter(Boolean)
    .join(" ")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ");
  if (!titles) return false;
  return ADULT_SEX_PHRASE.test(titles.replace(LEGIT_SEX_PHRASES, " "));
}

/** Sync verdict from the fields already in hand. */
export function isAdultTitle(item) {
  if (!item) return false;
  if (String(item.rating || "").toLowerCase() === "rx") return true;
  if ((item.genres || []).some(isBlockedGenre)) return true;
  return hasAdultSexPhrase(item);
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

/** Async verdict for an item: fetch its detail record once per
    session and classify that (rating + genres + title). A failed
    fetch keeps the title (never hide on no data — that would take
    action titles down with a network hiccup). */
export function familyVerdict(item, getAnime) {
  const id = item?.id ?? item?.animeId;
  if (!verdicts.has(id)) {
    verdicts.set(
      id,
      Promise.resolve()
        .then(() => getAnime(id))
        .then((d) => isAdultTitle(d?.anime || d))
        .catch(() => false)
    );
  }
  return verdicts.get(id);
}

/** Direct-play gate: with Family mode on, an adult title must not
    play even when reached directly (detail page, Continue Watching,
    Downloads, cross-series step) instead of through a filtered
    catalogue. Sync fields in hand decide first — the detail page
    passes its rating/genres through, so the common play path pays
    no extra fetch. A context with no rating/genre data (Continue
    Watching, a downloaded copy) is checked against its detail
    record once per session; offline that fetch fails and only the
    title phrase could block, so a downloaded title with an
    innocent name still plays offline. */
export async function familyPlayBlocked(ctx, getAnime) {
  if (!isFamilyMode() || !ctx) return false;
  const item = {
    id: ctx.animeId,
    title: ctx.animeTitle,
    rating: ctx.rating,
    genres: ctx.genres,
  };
  if (isAdultTitle(item)) return true;
  if (ctx.rating || (ctx.genres || []).length) return false;
  if (ctx.animeId == null || !getAnime) return false;
  return familyVerdict(item, getAnime);
}
