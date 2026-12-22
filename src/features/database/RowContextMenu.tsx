import { CornerDownRight, Maximize2, Trash2 } from "lucide-react";
import { MenuDivider, MenuItem, MenuList } from "../../components/Menu";
import { Popover } from "../../components/Popover";
import { pageName } from "../../core/block-tree";
import type { NotePage } from "../../core/types";
import type { AnchorRect } from "../../hooks/useAnchoredPosition";

/** Right-click context menu for a database row: Open, optional Add sub-item, and Move to trash. */
export function RowContextMenu({
  row,
  anchor,
  onOpen,
  onAddSubItem,
  onTrash,
  onClose,
}: {
  row: NotePage | undefined;
  anchor: AnchorRect | null;
  onOpen(rowId: string): void;
  onAddSubItem?: (row: NotePage) => void;
  onTrash(rowId: string): void;
  onClose(): void;
}) {
  return (
    <Popover
      open={Boolean(anchor && row)}
      anchor={anchor}
      placement="bottom-start"
      label="行操作"
      mobileSheet={{ title: row ? pageName(row) || "行操作" : "行操作" }}
      onDismiss={onClose}
    >
      {row ? (
        <MenuList label="行操作" autoFocus>
          <MenuItem icon={<Maximize2 size={16} />} label="打开" onSelect={() => { onClose(); onOpen(row.id); }} />
          {onAddSubItem ? (
            <MenuItem icon={<CornerDownRight size={16} />} label="添加子项" onSelect={() => { onClose(); onAddSubItem(row); }} />
          ) : null}
          <MenuDivider />
          <MenuItem
            icon={<Trash2 size={16} />}
            label="移入回收站"
            tone="danger"
            onSelect={() => { onClose(); onTrash(row.id); }}
          />
        </MenuList>
      ) : <div />}
    </Popover>
  );
}
