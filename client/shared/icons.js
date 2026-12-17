/* ----------------------------------------------------------------- icons */

const glyph = (children, props) =>
  h(
    'svg',
    {
      width: 15,
      height: 15,
      viewBox: '0 0 24 24',
      fill: 'none',
      'aria-hidden': true,
      ...(props ?? {}),
    },
    children,
  )

const stroke = (d, extra) =>
  h('path', {
    d,
    stroke: 'currentColor',
    strokeWidth: 1.75,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    ...(extra ?? {}),
  })

const RefreshIcon = (props) =>
  glyph(
    [
      stroke('M19.5 12a7.5 7.5 0 1 1-2.2-5.3', { key: 'a' }),
      stroke('M19.8 4.6v4.6h-4.6', { key: 'b' }),
    ],
    props,
  )
const SearchIcon = (props) =>
  glyph(
    [
      h('circle', { key: 'c', cx: 11, cy: 11, r: 6.6, stroke: 'currentColor', strokeWidth: 1.75 }),
      stroke('M16.2 16.2 20.5 20.5', { key: 'l' }),
    ],
    props,
  )
const CheckIcon = (props) => glyph(stroke('M5.2 12.6 9.6 17 19 7.4'), props)
/** 回撤：逆时针箭头。 */
const RewindIcon = (props) =>
  glyph(
    [
      stroke('M4.2 9.4A8 8 0 1 1 4 14.4', { key: 'a' }),
      stroke('M4.2 4.6v5h5', { key: 'b' }),
    ],
    props,
  )

const TrashIcon = (props) =>
  glyph(
    [
      stroke('M4.5 7h15', { key: 'a' }),
      stroke('M9.6 7V5.3h4.8V7', { key: 'b' }),
      stroke('M6.8 7 7.7 19.2h8.6L17.2 7', { key: 'c' }),
    ],
    props,
  )
const PowerIcon = (props) => glyph([stroke('M12 3.6v8', { key: 'a' }), stroke('M7.4 6.6a7.4 7.4 0 1 0 9.2 0', { key: 'b' })], props)
const DownloadIcon = (props) =>
  glyph(
    [
      stroke('M12 4v9.6', { key: 'a' }),
      stroke('M8.4 10.4 12 13.9l3.6-3.5', { key: 'b' }),
      stroke('M4.9 17.6v1.1a1.5 1.5 0 0 0 1.5 1.5h11.2a1.5 1.5 0 0 0 1.5-1.5v-1.1', { key: 'c' }),
    ],
    props,
  )
const LinkIcon = (props) =>
  glyph(
    [
      stroke('M8.6 15.4 15.4 8.6', { key: 'a' }),
      stroke('M10 8.6h5.4V14', { key: 'b' }),
    ],
    props,
  )
const ChatIcon = (props) =>
  glyph(
    [
      stroke('M20 12.2c0 3.6-3.6 6.5-8 6.5-1 0-2-.15-2.9-.42L4.4 19.8l1.2-3.3A6.1 6.1 0 0 1 4 12.2C4 8.6 7.6 5.7 12 5.7s8 2.9 8 6.5Z', { key: 'a' }),
    ],
    props,
  )
/** A published page: a frame with a title bar, distinct from the globe used by the browser. */
const SitesIcon = (props) =>
  glyph(
    [
      h('rect', { key: 'r', x: 3.6, y: 4.8, width: 16.8, height: 14.4, rx: 2.2, stroke: 'currentColor', strokeWidth: 1.75 }),
      stroke('M3.6 9.2h16.8', { key: 'a' }),
      stroke('M7.4 15.4h5.2', { key: 'b' }),
    ],
    props,
  )

const GlobeIcon = (props) =>
  glyph(
    [
      h('circle', { key: 'c', cx: 12, cy: 12, r: 7.4, stroke: 'currentColor', strokeWidth: 1.75 }),
      stroke('M4.8 12h14.4', { key: 'a' }),
      stroke('M12 4.6c2 2.2 3 4.6 3 7.4s-1 5.2-3 7.4c-2-2.2-3-4.6-3-7.4s1-5.2 3-7.4Z', { key: 'b' }),
    ],
    props,
  )
const RouteIcon = (props) =>
  glyph(
    [
      h('circle', { key: 'a', cx: 6.4, cy: 7.2, r: 2.4, stroke: 'currentColor', strokeWidth: 1.75 }),
      h('circle', { key: 'b', cx: 17.6, cy: 16.8, r: 2.4, stroke: 'currentColor', strokeWidth: 1.75 }),
      stroke('M8.8 7.2h4.1a3.4 3.4 0 0 1 3.4 3.4v.6a3.2 3.2 0 0 1-3.2 3.2H8.6', { key: 'c' }),
    ],
    props,
  )
const OpenIcon = (props) =>
  glyph(
    [
      stroke('M13.4 5.6h5v5', { key: 'a' }),
      stroke('M18.4 5.6 11 13', { key: 'b' }),
      stroke('M16.4 13.6v3.8a1.6 1.6 0 0 1-1.6 1.6H6.6A1.6 1.6 0 0 1 5 17.4V9.2a1.6 1.6 0 0 1 1.6-1.6h3.8', { key: 'c' }),
    ],
    props,
  )
const ArchiveIcon = (props) =>
  glyph(
    [
      stroke('M3.8 5.2h16.4v3.6H3.8z', { key: 'a' }),
      stroke('M5.4 8.8v9a1.6 1.6 0 0 0 1.6 1.6h10a1.6 1.6 0 0 0 1.6-1.6v-9', { key: 'b' }),
      stroke('M12 11.6v4.8', { key: 'c' }),
      stroke('M9.8 14.4 12 16.6l2.2-2.2', { key: 'd' }),
    ],
    props,
  )
const OverviewIcon = (props) =>
  glyph(
    [
      stroke('M4 5h6v6H4z', { key: 'a' }),
      stroke('M14 5h6v4H14z', { key: 'b' }),
      stroke('M14 13h6v6H14z', { key: 'c' }),
      stroke('M4 15h6v4H4z', { key: 'd' }),
    ],
    props,
  )
const ClearIcon = (props) =>
  glyph(
    [
      stroke('M18 6 6 18', { key: 'a' }),
      stroke('M6 6 18 18', { key: 'b' }),
    ],
    props,
  )
const EyeIcon = (props) =>
  glyph(
    [
      stroke('M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7Z', { key: 'a' }),
      h('circle', { key: 'b', cx: 12, cy: 12, r: 3, stroke: 'currentColor', strokeWidth: 1.75 }),
    ],
    props,
  )
const EyeOffIcon = (props) =>
  glyph(
    [
      stroke('M9.88 9.88a3 3 0 1 0 4.24 4.24', { key: 'a' }),
      stroke('M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68', { key: 'b' }),
      stroke('M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61', { key: 'c' }),
      stroke('M2 2 22 22', { key: 'd' }),
    ],
    props,
  )
const CopyIcon = (props) =>
  glyph(
    [
      stroke('M16 4H8a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2Z', { key: 'a' }),
      stroke('M4 8v10a2 2 0 0 0 2 2h10', { key: 'b' }),
    ],
    props,
  )
const PurgeIcon = (props) =>
  glyph(
    [
      stroke('M12 3.2 4.8 6.4v5.4c0 4.8 3.1 9.2 7.2 10.2 4.1-1 7.2-5.4 7.2-10.2V6.4L12 3.2Z', { key: 'a' }),
      stroke('M12 8.4v7.2', { key: 'b' }),
      stroke('M9.6 12h4.8', { key: 'c' }),
    ],
    props,
  )
const FolderIcon = (props) =>
  glyph(
    [
      stroke('M3.8 6.4h4.4l2 2.2h8a1.4 1.4 0 0 1 1.4 1.4v7.6a1.4 1.4 0 0 1-1.4 1.4H3.8a1.4 1.4 0 0 1-1.4-1.4V7.8a1.4 1.4 0 0 1 1.4-1.4Z', { key: 'a' }),
    ],
    props,
  )
/** Rules: a document whose body carries a check, distinct from the purge shield. */
const SkillIcon = (props) =>
  glyph(
    [
      stroke('M5 8.6 12 4.4l7 4.2-7 4.2-7-4.2Z', { key: 'a' }),
      stroke('M5 12.2l7 4.2 7-4.2', { key: 'b' }),
      stroke('M5 15.8l7 4.2 7-4.2', { key: 'c' }),
    ],
    props,
  )

const UploadIcon = (props) =>
  glyph(
    [
      stroke('M12 15.4V5.6', { key: 'a' }),
      stroke('M8.4 9 12 5.5 15.6 9', { key: 'b' }),
      stroke('M4.9 15.6v2a1.5 1.5 0 0 0 1.5 1.5h11.2a1.5 1.5 0 0 0 1.5-1.5v-2', { key: 'c' }),
    ],
    props,
  )

const RulesIcon = (props) =>
  glyph(
    [
      stroke('M6 3.8h8.4L19 8.4v11.8H6V3.8Z', { key: 'a' }),
      stroke('M14.4 3.8v4.6H19', { key: 'b' }),
      stroke('M9.2 12.8l1.9 1.9 3.7-4.1', { key: 'c' }),
      stroke('M9.2 17.6h5.6', { key: 'd' }),
    ],
    props,
  )
/** GitHub: a branch with a commit, distinct from the proxy route. */
const GithubIcon = (props) =>
  glyph(
    [
      h('circle', { key: 'a', cx: 6.4, cy: 5.8, r: 2.2, stroke: 'currentColor', strokeWidth: 1.75 }),
      h('circle', { key: 'b', cx: 6.4, cy: 18.2, r: 2.2, stroke: 'currentColor', strokeWidth: 1.75 }),
      h('circle', { key: 'c', cx: 17.6, cy: 8.2, r: 2.2, stroke: 'currentColor', strokeWidth: 1.75 }),
      stroke('M6.4 8v8', { key: 'd' }),
      stroke('M17.6 10.4c0 4.4-3.4 6.6-8 6.8', { key: 'e' }),
    ],
    props,
  )
/** Presets: stacked layers, one composition over another. */
const PresetsIcon = (props) =>
  glyph(
    [
      stroke('M4 8.4 12 4.2l8 4.2-8 4.2-8-4.2Z', { key: 'a' }),
      stroke('M4 12.4l8 4.2 8-4.2', { key: 'b' }),
      stroke('M4 16.2l8 4.2 8-4.2', { key: 'c' }),
    ],
    props,
  )
/** 自动换行：三段线条，最后一段折回。 */
const WrapIcon = (props) =>
  glyph([stroke('M4 6.5h16', { key: 'a' }), stroke('M4 12h11a3 3 0 0 1 0 6h-3.2', { key: 'b' }), stroke('M9.4 16.2 6.8 18.8l2.6 2.6', { key: 'c' })], props)
const PlayIcon = (props) => glyph([stroke('M8.6 5.8 17 12l-8.4 6.2V5.8Z', { key: 'a' })], props)
const PauseIcon = (props) => glyph([stroke('M9.6 6v12', { key: 'a' }), stroke('M14.4 6v12', { key: 'b' })], props)
const PlusIcon = (props) => glyph([stroke('M12 6.4v11.2', { key: 'a' }), stroke('M6.4 12h11.2', { key: 'b' })], props)
const MinusIcon = (props) => glyph([stroke('M6.4 12h11.2', { key: 'a' })], props)
const FullscreenIcon = (props) =>
  glyph(
    [
      stroke('M4.6 9.4V4.6h4.8', { key: 'a' }),
      stroke('M14.6 4.6h4.8v4.8', { key: 'b' }),
      stroke('M19.4 14.6v4.8h-4.8', { key: 'c' }),
      stroke('M9.4 19.4H4.6v-4.8', { key: 'd' }),
    ],
    props,
  )
const ChevronDownIcon = (props) => glyph(stroke('M6 9l6 6 6-6'), props)
const ChevronRightIcon = (props) => glyph(stroke('M9 6l6 6-6 6'), props)
const ChevronLeftIcon = (props) => glyph(stroke('M15 6l-6 6 6 6'), props)
const BackIcon = (props) => glyph([stroke('M19 12H5', { key: 'a' }), stroke('m11 18-6-6 6-6', { key: 'b' })], props)

const Spinner = ({ size }) => h(RefreshIcon, { className: 'yk-spin', width: size ?? 15, height: size ?? 15 })
