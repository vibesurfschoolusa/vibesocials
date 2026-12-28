import { describe, expect, it } from "vitest";

import { choosePages } from "./choosePages";

const HOME = new URL("https://www.kai.example/");
const paths = (links: [string, string][], home = HOME) =>
  choosePages(home, links.map(([href, label]) => ({ href, label }))).map((url) => url.pathname + url.search);

describe("choosePages", () => {
  it("an English menu: services, questions, about, area, then the next best, in at most five", () => {
    expect(
      paths([
        ["/", "Home"],
        ["/about-us/", "About us"],
        ["/services/", "Services"],
        ["/blog/", "Blog"],
        ["/gallery/", "Gallery"],
        ["/contact/", "Contact"],
        ["/faq/", "FAQ"],
        ["/service-areas/", "Service areas"],
        ["/cart/", "Cart"],
        ["/privacy-policy/", "Privacy"],
      ]),
    ).toEqual(["/services/", "/faq/", "/about-us/", "/contact/", "/service-areas/"]);
  });

  it("a Spanish menu", () => {
    expect(
      paths([
        ["/galeria", "Galería"],
        ["/quienes-somos", "Quiénes somos"],
        ["/clases", "Clases"],
        ["/preguntas-frecuentes", "Preguntas frecuentes"],
        ["/contacto", "Contacto"],
        ["/mi-cuenta", "Mi cuenta"],
        ["/politica-de-privacidad", "Privacidad"],
      ]),
    ).toEqual(["/clases", "/preguntas-frecuentes", "/quienes-somos", "/contacto", "/galeria"]);
  });

  it("a German menu, with umlauts and joined words", () => {
    expect(
      paths([
        ["/ueber-uns", "Über uns"],
        ["/surfkurse", "Surfkurse"],
        ["/warenkorb", "Warenkorb"],
        ["/haeufige-fragen", "Häufige Fragen"],
        ["/zeiten", "Öffnungszeiten"],
        ["/datenschutz", "Datenschutz"],
        ["/bilder", "Bilder"],
      ]),
    ).toEqual(["/surfkurse", "/haeufige-fragen", "/ueber-uns", "/zeiten", "/bilder"]);
  });

  it.each([
    ["French", [["/cours", "Nos cours"], ["/questions", "Questions fréquentes"], ["/a-propos", "À propos"], ["/horaires", "Horaires"]]],
    ["Portuguese", [["/aulas", "Aulas"], ["/perguntas", "Perguntas frequentes"], ["/quem-somos", "Quem somos"], ["/localizacao", "Localização"]]],
    ["Italian", [["/servizi", "Servizi"], ["/domande", "Domande frequenti"], ["/chi-siamo", "Chi siamo"], ["/dove", "Dove siamo"]]],
  ] as [string, [string, string][]][])("%s words, whatever the menu's order", (_language, links) => {
    expect(paths([["/x", "X"], ...[...links].reverse()])).toEqual([...links.map(([href]) => href), "/x"]);
  });

  it("a language the words don't cover: the top-level pages in the site's order", () => {
    expect(paths([["/usluge", "Usluge"], ["/usluge/ena/dva", "Ena"], ["/o-nama", "O nama"], ["/cijene", "Cijene"]])).toEqual(["/usluge", "/o-nama", "/cijene"]);
  });

  it("the home page in another language is no page of its own", () => {
    expect(paths([["/es/", "Español"], ["/pt-br", "Português"], ["/rates", "Rates"]])).toEqual(["/rates"]);
  });

  it("same site only, www or not, http or https", () => {
    expect(
      paths([
        ["https://kai.example/services", "Services"],
        ["http://www.kai.example/faq", "FAQ"],
        ["https://shop.kai.example/about", "About"],
        ["https://facebook.com/about", "About"],
        ["//evil.example/contact", "Contact"],
        ["https://kai.example:8443/hours", "Hours"],
        ["mailto:kai@kai.example", "Contact"],
        ["tel:123", "Contact"],
        ["javascript:void(0)", "Menu"],
        ["http://[bad", "Menu"],
      ]),
    ).toEqual(["/services", "/faq"]);
  });

  it("no home page, fragment, duplicate or file", () => {
    expect(
      paths([
        ["#services", "Services"],
        ["/", "Services"],
        ["/index.html", "Home"],
        ["https://kai.example", "Home"],
        ["/services#prices", "Prices"],
        ["/services/", "Services"],
        ["/menu.pdf", "Menu"],
        ["/photo.JPG", "Photo"],
        ["/about.html", "About"],
      ]),
    ).toEqual(["/services", "/about.html"]);
  });

  it("never a shop, account, legal, tag, category or feed page, or a single post", () => {
    expect(
      paths([
        ["/checkout", "Checkout"],
        ["/my-account", "My account"],
        ["/login", "Log in"],
        ["/p/12", "Terms and conditions"],
        ["/legal", "Cookie policy"],
        ["/tag/services", "services"],
        ["/category/lessons", "Lessons"],
        ["/product-category/boards", "Boards"],
        ["/feed/", "Entries RSS"],
        ["/services/feed", "Services"],
        ["/blog/our-services-in-may", "Our services in May"],
        ["/news/faq-update", "FAQ update"],
        ["/2024/05/about-us", "About us"],
        ["/shop?add-to-cart=9", "Services"],
      ]),
    ).toEqual([]);
  });

  // Seen on a real site, 2026-12-28: a brewery's job ads ("Stellenangebote") passed for what it offers.
  it.each([
    "/unsere-stellenangebote/", "/karriere", "/careers", "/jobs", "/empleo", "/trabaja-con-nosotros", "/recrutement",
    "/trabalhe-conosco", "/lavora-con-noi",
  ])("never a page of job ads: %s", (path) => {
    expect(paths([["/bier", "Bier"], [path, path.slice(1)]])).toEqual(["/bier"]);
  });

  // Review 2026-12-28: any trade must be able to use this, and these words sell things too.
  it.each([
    ["/golf-cart-rentals", "Golf Cart Rentals"],
    ["/cookies", "Cookies"],
    ["/gift-basket-delivery", "Gift Basket Delivery"],
    ["/services/account-management", "Account Management"],
    ["/feed", "Feed"],
    ["/recent-jobs", "Recent Jobs"],
    ["/privacy-fences", "Privacy Fences"],
    ["/vallas-de-privacidad", "Vallas de privacidad"],
    ["/carrelli", "Carrello elevatore"],
    ["/carrinho-de-bebe", "Carrinho de bebê"],
    ["/panier-garni", "Panier garni"],
    ["/politica-de-cancelacion", "Política de cancelación"],
    ["/roma-termini", "Roma Termini"],
    ["/zum-kurs-anmelden", "Zum Kurs anmelden"],
    ["/kontakt", "Kontakt & Impressum"],
    ["/kontakt-impressum", "Impressum und Kontakt"],
    ["/cookies-and-cakes", "Cookies and Cakes"],
    ["/work-with-us", "Work with us"],
  ])("a page that sells something with such a word stays: %s", (path, label) => {
    expect(paths([[path, label]])).toEqual([path]);
  });

  it.each([
    ["/shop/cart", "Cart (0)"],
    ["/x", "Cart (12)"],
    ["/account", "Me"],
    ["/customer/account/create", "Join"],
    ["/x", "Privacy"],
    ["/privacy-policy", "Your data"],
    ["/x", "Privacy & Terms"],
    ["/x", "Privacy & Cookies"],
    ["/cookies-and-privacy", "Your data"],
    ["/x", "Terms and Privacy"],
    ["/x", "Privacy Center"],
    ["/x", "Impressum"],
    ["/x", "Impressum & Datenschutz"],
    ["/x", "Datenschutz und Cookies"],
    ["/x", "Protection des données"],
    ["/x", "Protección de datos"],
    ["/x", "Offene Stellen"],
    ["/x", "Finalizar compra"],
    ["/x", "Website Terms of Service"],
    ["/x", "Cookie settings"],
    ["/x", "Términos y condiciones"],
    ["/x", "Política de privacidad"],
    ["/x", "Política de cookies"],
    ["/x", "Politique de confidentialité"],
    ["/x", "Mon panier"],
    ["/x", "Datenschutzerklärung"],
    ["/x", "Anmelden"],
    ["/x", "Política de privacidade"],
    ["/x", "Termos de uso"],
    ["/x", "Termini e condizioni"],
    ["/x", "Accedi"],
  ])("still never %s, %s", (path, label) => {
    expect(paths([[path, label]])).toEqual([]);
  });

  it("never a link of more than 2,048 characters", () => {
    expect(paths([[`/services/${"a".repeat(2_048)}`, "Services"], ["/faq", "FAQ"]])).toEqual(["/faq"]);
  });

  it("a word that only contains a refused one stays", () => {
    expect(paths([["/accounting", "Accounting services"], ["/vintage", "Vintage"]])).toEqual(["/accounting", "/vintage"]);
  });

  it("pages under the home page's own folder count as top-level", () => {
    expect(paths([["/es/precios", "Precios"], ["/es/", "Inicio"]], new URL("https://kai.example/es/"))).toEqual(["/es/precios"]);
  });
});
