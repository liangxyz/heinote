import { ArrowLeftRight, Braces, ChevronRight, Columns3, Copy, CornerDownRight, CornerUpLeft, Database, Download, Group, Image as ImageIcon, Link, Link2, MessagesSquare, Palette, Replace, Rows3, Trash2 } from "lucide-react";
import { useRef, useState } from "react";
import { MenuDivider, MenuItem, MenuList } from "../../components/Menu";
import { Popover } from "../../components/Popover";
import { rectOf, type AnchorRect } from "../../hooks/useAnchoredPosition";
import { soleImage } from "../../core/inline-content";
import { normalizeSimpleTable } from "../../core/simple-table";
import type { Block, BlockKind, ContentColor } from "../../core/types";
import { BLOCK_MENU_LABELS, blockDefinition, blockKeyHint } from "./block-registry";
import { ColorMenu } from "./ColorMenu";

const TURN_INTO: BlockKind[] = [
  "text", "heading1", "heading2", "heading3", "heading4", "heading5", "todo", "bullet", "numbered",
  "quote", "callout", "code", "divider",
];

/** The menu for selected paragraphs (⌘/): what Notion offers for blocks,
 *  minus comments, which HeiNote has no model for — and, since a paragraph is
 *  not a block here, a way to make them one. It acts on all of them. */
export function BlockMenu({
  anchor,
  blocks,
  onClose,
  onDelete,
  onDuplicate,
  onTurnInto,
  onColor,
  onMoveTo,
  onMakeBlock,
  onCopyBlockLink,
  onDiscussInChat,
  onCopyImage,
  onReplace,
  onDownload,
  onTurnIntoDatabase,
  onFormatJson,
  onTableHeader,
  onTableFit,
  onTurnIntoLink,
}: {
  anchor: AnchorRect;
  blocks: Block[];
  onClose(): void;
  onDelete(): void;
  onDuplicate(): void;
  onTurnInto(kind: BlockKind): void;
  onColor(color: ContentColor | undefined): void;
  onMoveTo(): void;
  /** Groups the paragraphs into a block. */
  onMakeBlock(): void;
  /** Groups them into a block (unless they are one already) and copies its link. */
  onCopyBlockLink(): void;
  onDiscussInChat?(): void;
  onCopyImage?(): void;
  onReplace(): void;
  onDownload(): void;
  /** A list's lines, or a table, turned into a database — offered only when
   *  they can be. */
  onTurnIntoDatabase?(): void;
  /** Contiguous non-code paragraphs forming a valid JSON object/array,
   *  merged and formatted into a JSON code block. */
  onFormatJson?(): void;
  /** A table's header row or column switched, as Notion's table menu does. */
  onTableHeader?(block: Block, which: "header_row" | "header_column"): void;
  /** Fits a table's columns to its content without crushing wide tables. */
  onTableFit?(block: Block): void;
  /** A card back to the line it came from: its address, linked. */
  onTurnIntoLink?(): void;
}) {
  const turnRef = useRef<HTMLButtonElement | null>(null);
  const colorRef = useRef<HTMLButtonElement | null>(null);
  const [turnOpen, setTurnOpen] = useState(false);
  const [colorOpen, setColorOpen] = useState(false);
  const colors = new Set(blocks.map((block) => block.color));
  const color = colors.size === 1 ? blocks[0]?.color : undefined;
  // A folded block is a whole block, not a line in a colour or a costume.
  const colorable = blocks.some((block) => block.kind !== "divider" && block.kind !== "page" && block.kind !== "embed");
  const several = blocks.length > 1;
  const kinds = new Set(blocks.map((block) => block.kind));
  const kind = kinds.size === 1 ? blocks[0]?.kind : undefined;
  const solePicture = !several && blocks[0] && blocks[0].kind !== "code" && blocks[0].kind !== "file"
    ? soleImage(blocks[0].content)
    : null;
  // A child page or a database is not text in a different costume: turning
  // its block into a heading would leave the page it points at orphaned. An
  // image or a file is its bytes, not words, either.
  const convertible = blocks.some((block) => (
    block.kind !== "page"
    && block.kind !== "table"
    && block.kind !== "embed"
    && block.kind !== "file"
    && !(block.kind !== "code" && soleImage(block.content))
  ));
  // A card is its link, shown: it goes back to being the link.
  const card = !several && blocks[0]?.kind === "embed" ? blocks[0] : undefined;
  const media = !several && blocks[0] && blocks[0].kind === "file" ? blocks[0] : undefined;
  const table = !several && blocks[0]?.kind === "table" ? blocks[0] : undefined;
  const headers = table ? normalizeSimpleTable(table.table) : undefined;
  const hasConvertOrColor = convertible || Boolean(onTurnIntoDatabase) || Boolean(onFormatJson) || colorable;
  const hasMediaOrLink = Boolean(solePicture || media || (card && onTurnIntoLink));

  return (
    <>
      <Popover open anchor={anchor} placement="bottom-start" label="段落操作" group="block-menu" mobileSheet={{ title: "段落操作" }} onDismiss={onClose}>
        <MenuList label="段落操作" autoFocus>
          {several ? <div className="menu__section-title">已选 {blocks.length} 个段落</div> : null}
          {/* A table's own switches first, as at the top of Notion's. */}
          {table && headers && onTableHeader ? (
            <>
              <MenuItem icon={<Rows3 size={16} />} label="标题行" selected={headers.header_row} onSelect={() => { onClose(); onTableHeader(table, "header_row"); }} />
              <MenuItem icon={<Columns3 size={16} />} label="标题列" selected={headers.header_column} onSelect={() => { onClose(); onTableHeader(table, "header_column"); }} />
              {onTableFit ? <MenuItem icon={<ArrowLeftRight size={16} />} label="自动适配列宽" onSelect={() => { onClose(); onTableFit(table); }} /> : null}
              <MenuDivider />
            </>
          ) : null}
          {convertible ? (
            <button
              type="button"
              ref={turnRef}
              data-menu-item
              role="menuitem"
              className={`menu__item ${turnOpen ? "is-active" : ""}`}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => { setColorOpen(false); setTurnOpen((open) => !open); }}
            >
              <span className="menu__icon"><CornerUpLeft size={16} /></span>
              <span className="menu__copy"><span className="menu__label">转换为</span></span>
              <span className="menu__hint"><ChevronRight size={14} /></span>
            </button>
          ) : null}
          {/* Lines of a list, or a table: into a database, beside the kinds
              they can turn into (features/database/convert.ts). */}
          {onTurnIntoDatabase ? (
            <MenuItem icon={<Database size={16} />} label="转为数据库" onSelect={() => { onClose(); onTurnIntoDatabase(); }} />
          ) : null}
          {onFormatJson ? (
            <MenuItem icon={<Braces size={16} />} label="格式化 JSON" onSelect={() => { onClose(); onFormatJson(); }} />
          ) : null}
          {colorable ? (
            <button
              type="button"
              ref={colorRef}
              data-menu-item
              role="menuitem"
              className={`menu__item ${colorOpen ? "is-active" : ""}`}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => { setTurnOpen(false); setColorOpen((open) => !open); }}
            >
              <span className="menu__icon"><Palette size={16} /></span>
              <span className="menu__copy"><span className="menu__label">颜色</span></span>
              <span className="menu__hint"><ChevronRight size={14} /></span>
            </button>
          ) : null}
          {hasConvertOrColor ? <MenuDivider /> : null}
          {solePicture && onCopyImage ? <MenuItem icon={<ImageIcon size={16} />} label="复制图片" onSelect={() => { onClose(); onCopyImage(); }} /> : null}
          {media || solePicture ? <MenuItem icon={<Replace size={16} />} label={solePicture ? "替换图片" : "替换文件"} onSelect={() => { onClose(); onReplace(); }} /> : null}
          {media?.file || solePicture ? <MenuItem icon={<Download size={16} />} label="下载" onSelect={() => { onClose(); onDownload(); }} /> : null}
          {card && onTurnIntoLink ? <MenuItem icon={<Link2 size={16} />} label="转为链接" onSelect={() => { onClose(); onTurnIntoLink(); }} /> : null}
          {hasMediaOrLink ? <MenuDivider /> : null}
          <MenuItem icon={<Copy size={16} />} label="创建副本" hint="⌘D" onSelect={() => { onClose(); onDuplicate(); }} />
          <MenuItem icon={<CornerDownRight size={16} />} label="移动到…" hint="⌘⇧P" onSelect={() => { onClose(); onMoveTo(); }} />
          <MenuItem icon={<Group size={16} />} label="组合为块" onSelect={() => { onClose(); onMakeBlock(); }} />
          <MenuItem icon={<Link size={16} />} label="复制块链接" onSelect={() => { onClose(); onCopyBlockLink(); }} />
          {!several && onDiscussInChat ? (
            <MenuItem icon={<MessagesSquare size={16} />} label="在聊天室讨论" onSelect={() => { onClose(); onDiscussInChat(); }} />
          ) : null}
          <MenuDivider />
          <MenuItem icon={<Trash2 size={16} />} label="删除" hint="Del" tone="danger" onSelect={() => { onClose(); onDelete(); }} />
        </MenuList>
      </Popover>

      <Popover
        open={colorOpen}
        anchor={colorRef.current ? rectOf(colorRef.current) : null}
        placement="right-start"
        label="颜色"
        group="block-menu"
        mobileSheet={{ title: "颜色" }}
        onDismiss={() => setColorOpen(false)}
      >
        <ColorMenu current={color} onPick={(next) => { setColorOpen(false); onClose(); onColor(next); }} />
      </Popover>

      <Popover
        open={turnOpen}
        anchor={turnRef.current ? rectOf(turnRef.current) : null}
        placement="right-start"
        label="转换为"
        group="block-menu"
        mobileSheet={{ title: "转换为" }}
        onDismiss={() => setTurnOpen(false)}
      >
        <MenuList label="转换为" autoFocus>
          {TURN_INTO.map((option) => {
            const definition = blockDefinition(option);
            const Icon = definition.icon;
            return (
              <MenuItem
                key={option}
                icon={<Icon size={16} />}
                label={BLOCK_MENU_LABELS[option]}
                hint={blockKeyHint(option)}
                selected={option === kind}
                onSelect={() => { setTurnOpen(false); onClose(); onTurnInto(option); }}
              />
            );
          })}
        </MenuList>
      </Popover>
    </>
  );
}
