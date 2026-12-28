import { isOpenablePublicUrl } from "@/lib/websiteAddress";

import type { PageLink } from "./pageText";

/**
 * Which pages of a site to read beside its home page ("Read my website"): the
 * ones a customer reads to know what the business does. Chosen by the words of
 * the links and their paths, in six languages; a site in another language gets
 * the top-level pages in the order it lists them. Pure.
 */

const PAGES_MAX = 5;

/**
 * Words are compared without accents and in lower case, from the start of a
 * word ("service" finds "services"); "*" finds it anywhere in one, for
 * German's joined words (Surfkurse).
 */
const TOPICS: readonly (readonly string[])[] = [
  // What it offers.
  [
    "service", "servicio", "servico", "servizi", "product", "produit", "produto", "prodott", "*produkt", "*leistung", "*angebot",
    "what we do", "classes", "lesson", "course", "cours", "*kurs", "*unterricht", "clases", "curso", "aulas", "corsi", "lezioni",
    "program", "treatment", "tratamiento", "tratamento", "trattament", "traitement", "soins", "*behandlung", "menu", "la carta",
    "la carte", "cardapio", "*speisekarte", "tours", "rental", "alquiler", "location de", "*verleih",
  ],
  // What customers ask.
  ["faq", "question", "preguntas", "*fragen", "perguntas", "domande", "how it works", "como funciona", "come funziona"],
  // Who it is.
  [
    "about", "who we are", "our story", "sobre", "nosotros", "quienes somos", "quem somos", "chi siamo", "a propos", "qui sommes",
    "notre histoire", "uber uns", "ueber uns", "wir uber uns", "conocenos",
  ],
  // Where and when.
  [
    "area", "service area", "location", "hours", "opening", "contact", "visit us", "find us", "directions", "contat", "*kontakt",
    "*offnungszeit", "*oeffnungszeit", "standort", "anfahrt", "einzugsgebiet", "ubicacion", "horario", "donde", "zona", "horaire",
    "adresse", "acces", "ou nous", "localizacao", "onde", "orari", "dove", "sede",
  ],
];
const PLACE = TOPICS.length - 1;

/** Phrases a business's facts are never behind, wherever they stand in a link or its path. */
const REFUSED = [
  "checkout", "login", "log in", "logout", "log out", "sign in", "signin", "my account", "your account", "shopping cart", "view cart",
  "my cart", "your cart", "add to cart", "shopping basket", "view basket", "privacy policy", "privacy notice", "privacy statement",
  "privacy settings", "privacy center", "privacy centre", "terms of", "terms and conditions", "terms conditions", "cookie policy", "cookies policy", "cookie notice",
  "cookie settings", "cookie preferences", "manage cookies", "rss",
  "mi cuenta", "iniciar sesion", "mi carrito", "ver carrito", "finalizar compra", "politica de privacidad", "politica de cookies",
  "proteccion de datos", "aviso legal", "terminos y condiciones", "terminos de", "condiciones de uso",
  "mon compte", "mon panier", "se connecter", "confidentialite", "politique de cookies", "protection des donnees", "mentions legales",
  "cgv", "conditions generales",
  "warenkorb", "mein konto", "datenschutzerklarung", "datenschutzhinweise", "datenschutzbestimmungen", "agb",
  "minha conta", "politica de privacidade", "protecao de dados", "termos de", "termos e condicoes",
  "il mio account", "informativa sulla privacy", "protezione dei dati", "termini e condizioni", "termini di",
  // Job ads, which "about us" and "what we offer" words also match.
  "job openings", "join our team", "trabaja con nosotros", "stellenangebote", "offene stellen", "trabalhe conosco", "lavora con noi",
];
/**
 * Words that also name what a business sells (golf carts, gift baskets, privacy
 * fences, account management), or stand beside something useful ("Kontakt &
 * Impressum"), so these only count when a link, or one part of its path, says
 * nothing else.
 */
const REFUSED_ALONE = new Set([
  "cart", "basket", "account", "privacy", "terms", "careers", "jobs",
  "carrito", "cesta", "privacidad", "terminos", "empleo",
  "panier", "connexion", "recrutement",
  "kasse", "konto", "anmelden", "datenschutz", "impressum", "karriere",
  "carrinho", "privacidade", "termos", "carrello", "accedi", "termini",
]);
const JOINING = new Set(["and", "und", "et", "y", "e", "ed"]);
/** Folders that hold lists of posts, or machine copies of a page. */
const REFUSED_FOLDERS = new Set([
  "tag", "tags", "category", "categories", "product-category", "product-tag", "categoria", "categorias", "categorie", "kategorie",
  "etiqueta", "etiquette", "schlagwort", "author", "wp-login", "wp-admin", "wp-json",
]);
/** A folder of posts: its own page may be read, one post in it is a single day's news. */
const POST_FOLDERS = new Set([
  "blog", "blogs", "news", "post", "posts", "article", "articles", "noticias", "novedades", "actualites", "actualite", "aktuelles",
  "neuigkeiten", "notizie", "novita",
]);
const DATED = /\/(?:19|20)\d\d\/\d{1,2}(?:\/|$)/;
const EXTENSION = /\.([a-z0-9]{1,5})$/i;
const PAGE_EXTENSION = /^(?:x?html?|shtml|php\d?|aspx?|jspx?|cfm)$/i;
/** "/es", "/pt-br": the home page in another language. */
const LANGUAGE_HOME = /^\/[a-z]{2}(?:-[a-z]{2})?$/i;
const INDEX_FILE = /\/(?:index|default)\.[a-z0-9]{1,5}$/i;

/** " about us ": lower case, without accents, words apart, padded so that " about" finds a word's start. */
function words(text: string): string {
  return ` ${text.normalize("NFD").replace(/\p{M}+/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;
}

function decoded(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

const siteOf = (url: URL) => url.hostname.replace(/^www\./, "");

export function sameSite(a: URL, b: URL): boolean {
  return siteOf(a) === siteOf(b);
}

/** A page's own name: its path without a closing slash or index file, and its query. */
const pageKey = (url: URL) => url.pathname.replace(INDEX_FILE, "/").replace(/\/$/, "") + url.search;

const segmentsOf = (path: string) => path.split("/").filter(Boolean);

interface Candidate {
  url: URL;
  labels: string[];
}

/** "Cart (2)" and "Privacy and Cookies", but not "Golf carts", nor "Cookies" alone: bakeries sell them. */
function onlyRefusedWords(text: string): boolean {
  const said = words(text).split(" ").filter((word) => word && !/^\d+$/.test(word) && !JOINING.has(word));
  return said.some((word) => REFUSED_ALONE.has(word)) && said.every((word) => word === "cookies" || REFUSED_ALONE.has(word));
}

function refused(url: URL, labels: readonly string[], text: string): boolean {
  const segments = segmentsOf(decoded(url.pathname).toLowerCase());
  const extension = EXTENSION.exec(segments.at(-1) ?? "");
  return (
    (extension !== null && !PAGE_EXTENSION.test(extension[1])) ||
    segments.some((segment) => REFUSED_FOLDERS.has(segment)) ||
    // A page's machine copy (/services/feed); a farm shop's own /feed is a page.
    segments.lastIndexOf("feed") > 0 ||
    [...labels, ...segments].some(onlyRefusedWords) ||
    segments.some((segment, index) => POST_FOLDERS.has(segment) && index < segments.length - 1) ||
    DATED.test(url.pathname) ||
    LANGUAGE_HOME.test(pageKey(url)) ||
    REFUSED.some((phrase) => text.includes(` ${phrase} `))
  );
}

/** The index in TOPICS, or -1. "Service areas" says where, not what. */
function topicOf(text: string): number {
  const says = (term: string) => (term.startsWith("*") ? text.includes(term.slice(1)) : text.includes(` ${term}`));
  if (says("service area")) return PLACE;
  return TOPICS.findIndex((terms) => terms.some(says));
}

export function choosePages(home: URL, links: readonly PageLink[]): URL[] {
  const candidates = new Map<string, Candidate>();
  for (const { href, label } of links) {
    if (!URL.canParse(href, home)) continue;
    const url = new URL(href, home);
    url.hash = "";
    if (!isOpenablePublicUrl(url) || !sameSite(url, home)) continue;
    const key = pageKey(url);
    if (key === pageKey(home)) continue;
    const known = candidates.get(key);
    if (known) known.labels.push(label);
    else candidates.set(key, { url, labels: [label] });
  }

  // Under the home page's own folder (/es/), its pages are the top level.
  const homeFolder = home.pathname.replace(/[^/]*$/, "");
  const pages = [...candidates.values()].flatMap(({ url, labels }) => {
    const text = words(`${labels.join(" ")} / ${decoded(url.pathname)} ${decoded(url.search)}`);
    if (refused(url, labels, text)) return [];
    const path = url.pathname.startsWith(homeFolder) ? url.pathname.slice(homeFolder.length) : url.pathname;
    return [{ url, topic: topicOf(text), depth: segmentsOf(path).length }];
  });

  // sort keeps the site's order among equals: "/services" comes before "/services/repairs".
  const onTopic = pages.filter((page) => page.topic !== -1).sort((a, b) => a.depth - b.depth);
  const firsts = TOPICS.flatMap((_terms, topic) => onTopic.find((page) => page.topic === topic) ?? []);
  const others = pages.filter((page) => page.topic === -1 && page.depth <= 1);
  return [...new Set([...firsts, ...onTopic, ...others])].slice(0, PAGES_MAX).map((page) => page.url);
}
