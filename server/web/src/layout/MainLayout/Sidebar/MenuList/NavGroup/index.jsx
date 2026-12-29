import PropTypes from 'prop-types';
import { useState, useCallback, useEffect } from 'react';
import { useLocation } from 'react-router-dom';

// material-ui
import { useTheme } from '@mui/material/styles';
import { Box, Collapse, Divider, List, ListSubheader, Typography } from '@mui/material';
import { IconChevronDown, IconChevronRight } from '@tabler/icons-react';

// project imports
import NavItem from '../NavItem';
import NavCollapse from '../NavCollapse';
import { varAlpha } from 'themes/utils';

// ==============================|| SIDEBAR MENU LIST GROUP ||============================== //

const NavGroup = ({ item, isMini = false }) => {
  const theme = useTheme();
  const { pathname } = useLocation();
  const active = item.children.some((child) => child.url === pathname);
  const [open, setOpen] = useState(!item.defaultCollapsed || active);

  useEffect(() => {
    if (active) setOpen(true);
  }, [active, pathname]);

  const handleToggle = useCallback(() => {
    setOpen((prev) => !prev);
  }, []);

  const items = item.children?.map((menu) => {
    switch (menu.type) {
      case 'collapse':
        return <NavCollapse key={menu.id} menu={menu} level={1} isMini={isMini} />;
      case 'item':
        return <NavItem key={menu.id} item={menu} level={1} isMini={isMini} />;
      default:
        return (
          <Typography key={menu.id} variant="h6" color="error" align="center">
            Menu Items Error
          </Typography>
        );
    }
  });

  if (isMini) {
    return (
      <Box sx={{ py: 0.5 }}>
        <Divider sx={{ mx: 1, mb: 1, borderColor: varAlpha(theme.palette.grey[500], 0.12) }} />
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: '4px', alignItems: 'center' }}>{items}</Box>
      </Box>
    );
  }

  return (
    <List
      disablePadding
      subheader={
        item.title && (
          <ListSubheader
            disableSticky
            disableGutters
            component="button"
            type="button"
            aria-expanded={open}
            onClick={handleToggle}
            sx={{
              display: 'flex',
              width: '100%',
              border: 0,
              alignItems: 'center',
              alignSelf: 'flex-start',
              gap: 0.5,
              cursor: 'pointer',
              position: 'relative',
              typography: 'overline',
              fontSize: '0.75rem',
              fontWeight: 700,
              lineHeight: 1.5,
              textTransform: 'uppercase',
              letterSpacing: '0.04em',
              color: theme.palette.text.secondary,
              p: theme.spacing(2, 1, 1, 1.5),
              transition: theme.transitions.create(['color', 'padding-left'], {
                duration: theme.transitions.duration.standard
              }),
              '&:hover': {
                pl: 2,
                color: theme.palette.text.primary,
                '& .nav-group-arrow': {
                  opacity: 1
                }
              },
              background: 'transparent'
            }}
          >
            <Box
              component="span"
              className="nav-group-arrow"
              sx={{
                order: 2,
                ml: 'auto',
                opacity: 0.8,
                display: 'inline-flex',
                transition: theme.transitions.create(['opacity'], {
                  duration: theme.transitions.duration.standard
                })
              }}
            >
              {open ? <IconChevronDown size={16} stroke={1.5} /> : <IconChevronRight size={16} stroke={1.5} />}
            </Box>
            {item.title}
          </ListSubheader>
        )
      }
    >
      <Collapse in={open} timeout="auto">
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>{items}</Box>
      </Collapse>
    </List>
  );
};

NavGroup.propTypes = {
  item: PropTypes.object,
  isMini: PropTypes.bool
};

export default NavGroup;
