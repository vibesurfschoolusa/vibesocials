import type { PictureColors } from "./colors";
import {
  DETAIL_GAP,
  DETAIL_LINE_HEIGHT,
  DETAIL_SIZE,
  FOOT_HEIGHT,
  HEIGHT,
  nameSize,
  PADDING,
  TEXT_WIDTH,
  WIDTH,
  WORDS_LINE_HEIGHT,
  WORDS_TRACKING,
} from "./layout";
import type { LogoMark } from "./logo";

export const FONT_NAME = "Geist";

const LOGO_GAP = 28;
const PLATE_PADDING = 16;
/** A logo this much wider than high holds the business's name already, if it is drawn large enough to read. */
const WIDE_LOGO = 1.8;
const READABLE_LOGO = { width: 200, height: 40 };
const logoSaysName = ({ width, height }: LogoMark) =>
  width / height >= WIDE_LOGO && width >= READABLE_LOGO.width && height >= READABLE_LOGO.height;

/** The picture as next/og reads it: every box is a flex box, and all styles are inline. */
export function pictureCard({
  words,
  size,
  detail,
  name,
  colors,
  mark,
}: {
  words: string;
  size: number;
  detail: string;
  name: string;
  colors: PictureColors;
  mark: LogoMark | null;
}) {
  const nameRoom = TEXT_WIDTH - (mark ? mark.width + LOGO_GAP + (mark.plate ? 2 * PLATE_PADDING : 0) : 0);
  const nameAt = nameSize(name, nameRoom);
  const showsName = name !== "" && !(mark && logoSaysName(mark));
  return (
    <div
      style={{
        width: WIDTH,
        height: HEIGHT,
        display: "flex",
        flexDirection: "column",
        background: colors.background,
        padding: `${PADDING}px ${PADDING}px ${PADDING - 8}px`,
        fontFamily: FONT_NAME,
      }}
    >
      <div style={{ display: "flex", flexDirection: "column", flexGrow: 1, justifyContent: "center" }}>
        <div
          style={{
            display: "flex",
            fontSize: size,
            lineHeight: WORDS_LINE_HEIGHT,
            letterSpacing: size * WORDS_TRACKING,
            color: colors.words,
            // The font in the code has one weight; an outline makes it bold.
            WebkitTextStrokeWidth: size * 0.026,
            WebkitTextStrokeColor: colors.words,
            textWrap: "balance",
          }}
        >
          {words}
        </div>
        {detail ? (
          <div
            style={{
              display: "flex",
              marginTop: DETAIL_GAP,
              fontSize: DETAIL_SIZE,
              lineHeight: DETAIL_LINE_HEIGHT,
              color: colors.detail,
            }}
          >
            {detail}
          </div>
        ) : null}
      </div>
      <div style={{ display: "flex", alignItems: "center", height: FOOT_HEIGHT, gap: LOGO_GAP }}>
        {mark ? (
          <div
            style={{
              display: "flex",
              flexShrink: 0,
              ...(mark.plate ? { background: mark.plate, padding: PLATE_PADDING, borderRadius: 24 } : {}),
            }}
          >
            {/* eslint-disable-next-line @next/next/no-img-element, jsx-a11y/alt-text -- drawn into a picture, never on a page */}
            <img src={mark.uri} width={mark.width} height={mark.height} />
          </div>
        ) : null}
        {showsName ? (
          <div
            style={{
              display: "flex",
              maxWidth: nameRoom,
              fontSize: nameAt,
              color: colors.name,
              WebkitTextStrokeWidth: nameAt * 0.022,
              WebkitTextStrokeColor: colors.name,
            }}
          >
            {name}
          </div>
        ) : null}
      </div>
    </div>
  );
}
