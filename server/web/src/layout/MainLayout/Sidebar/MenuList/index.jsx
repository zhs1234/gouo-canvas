import { useState } from 'react';
import { InputAdornment, TextField, Typography } from '@mui/material';
import { IconSearch } from '@tabler/icons-react';

// project imports
import NavGroup from './NavGroup';
import menuItem from 'menu-items';
import { useIsAdmin, useIsRoot } from 'utils/common';
import { useTranslation } from 'react-i18next';
import { useSelector } from 'react-redux';

// ==============================|| SIDEBAR MENU LIST ||============================== //
const MenuList = ({ isMini = false }) => {
  const userIsAdmin = useIsAdmin();
  const userIsRoot = useIsRoot();
  const { t } = useTranslation();
  const siteInfo = useSelector((state) => state.siteInfo);
  const [search, setSearch] = useState('');
  const query = isMini ? '' : search.trim().toLowerCase();
  const groups = menuItem.items.map((group) => {
    const title = t(`nav_${group.id}`, group.title);
    const children = group.children
      .filter((item) =>
        (!item.isAdmin || userIsAdmin) &&
        (!item.isRoot || userIsRoot) &&
        !(siteInfo.UserInvoiceMonth === false && item.id === 'invoice')
      )
      .map((item) => ({ ...item, title: t(item.id, item.title) }))
      .filter((item) => !query || [title, item.title, item.id].some((label) => label.toLowerCase().includes(query)));

    return { ...group, title, children, defaultCollapsed: !query && group.defaultCollapsed };
  }).filter((group) => group.children.length);

  return (
    <>
      {!isMini && (
        <TextField
          fullWidth
          size="small"
          type="search"
          value={search}
          placeholder={t('nav_search')}
          inputProps={{ 'aria-label': t('nav_search') }}
          InputProps={{ startAdornment: <InputAdornment position="start"><IconSearch size={17} /></InputAdornment> }}
          onChange={(event) => setSearch(event.target.value)}
          sx={{ mt: 1, '& .MuiOutlinedInput-root': { borderRadius: 2 } }}
        />
      )}
      {query && !groups.length && <Typography sx={{ p: 2 }} color="text.secondary">{t('nav_empty')}</Typography>}
      {groups.map((group) => <NavGroup key={`${group.id}-${Boolean(query)}`} item={group} isMini={isMini} />)}
    </>
  );
};

export default MenuList;
