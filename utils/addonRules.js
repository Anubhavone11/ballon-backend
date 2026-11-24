// utils/addonRules.js
// Shared by ProductView and Checkout so both enforce the same group rules
// (single / multiple choice, max picks, required groups, max quantity).

// The backend populates `addonCategory` with the group object (or a fallback "Extras" group).
export const groupOf = (addon) =>
  addon && addon.addonCategory && typeof addon.addonCategory === 'object' ? addon.addonCategory : null;

export const groupKey = (addon) => String(groupOf(addon)?._id || addon?.addonCategory || 'extras');

// Returns { next, error }. `next` is the new selection list.
export const toggleAddonSelection = (selected, addon) => {
  const exists = selected.find((a) => a.addonId === addon._id);
  if (exists) return { next: selected.filter((a) => a.addonId !== addon._id), error: null };

  const group = groupOf(addon);
  const gid = groupKey(addon);
  let base = selected;

  if (group?.selectionType === 'single') {
    // choosing another option in a single-choice group replaces the old one
    base = selected.filter((a) => a.groupId !== gid);
  } else if (group?.maxSelect > 0) {
    const inGroup = selected.filter((a) => a.groupId === gid).length;
    if (inGroup >= group.maxSelect) {
      return { next: selected, error: `You can pick up to ${group.maxSelect} from ${group.name}.` };
    }
  }

  return {
    next: [
      ...base,
      {
        addonId: addon._id,
        groupId: gid,
        name: addon.name,
        price: addon.price,
        quantity: 1,
        maxQuantity: addon.maxQuantity || 5,
        image: addon.image || ''
      }
    ],
    error: null
  };
};

// Clamp quantity between 1 and the add-on's maxQuantity. Returns { next, error }.
export const changeAddonQuantity = (selected, addonId, newQuantity) => {
  const item = selected.find((a) => a.addonId === addonId);
  if (!item || newQuantity < 1) return { next: selected, error: null };
  const max = item.maxQuantity || 5;
  if (newQuantity > max) return { next: selected, error: `You can add up to ${max} of "${item.name}".` };
  return {
    next: selected.map((a) => (a.addonId === addonId ? { ...a, quantity: newQuantity } : a)),
    error: null
  };
};

// First required group the customer has not satisfied yet (or null).
export const findMissingRequiredGroup = (availableAddons, selected) => {
  const groups = new Map();
  (availableAddons || []).forEach((a) => {
    const g = groupOf(a);
    if (g?.isRequired) groups.set(groupKey(a), g);
  });
  for (const [gid, g] of groups) {
    const count = selected.filter((s) => s.groupId === gid).length;
    if (count < Math.max(1, g.minSelect || 0)) return g;
  }
  return null;
};

// Group add-ons for display: [{ group, items }]
export const groupAddons = (addons) => {
  const map = new Map();
  (addons || []).forEach((a) => {
    const key = groupKey(a);
    if (!map.has(key)) map.set(key, { group: groupOf(a) || { _id: key, name: 'Extras' }, items: [] });
    map.get(key).items.push(a);
  });
  return [...map.values()];
};