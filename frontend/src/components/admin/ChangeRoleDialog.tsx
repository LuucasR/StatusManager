import {
  Alert,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControl,
  InputLabel,
  MenuItem,
  Select,
  Stack,
  Typography,
} from "@mui/material";
import { useEffect, useState } from "react";
import { api } from "../../api";
import { ROLE_META, ROLE_ORDER, WORK_MODES, type Role, type WorkMode } from "../roles";
import { t, tf, type TranslationKey } from "../../i18n";

type Target = { id: number; employeeNumber: number; name: string; role?: string; workMode?: string };

type Props = {
  employee: Target | null;
  onClose: () => void;
  onChanged: (message: string) => void;
};

export default function ChangeRoleDialog({ employee, onClose, onChanged }: Props) {
  const [role, setRole] = useState<Role>("EMPLOYEE");
  const [workMode, setWorkMode] = useState<WorkMode>("FIXED");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  const initialMode = (employee?.workMode as WorkMode | undefined) ?? "FIXED";
  const roleChanged = role !== employee?.role;
  const modeChanged = workMode !== initialMode;

  useEffect(() => {
    if (!employee) return;
    setRole((employee.role as Role) ?? "EMPLOYEE");
    setWorkMode((employee.workMode as WorkMode | undefined) ?? "FIXED");
    setError("");
  }, [employee]);

  async function submit() {
    if (!employee) return;
    setError("");
    setSaving(true);
    try {
      // Two endpoints on purpose: the role guards (your own, the last admin)
      // must not block a work-mode change, which has none.
      const messages: string[] = [];
      if (roleChanged) {
        await api(`/admin/employees/${employee.id}/role`, {
          method: "PATCH",
          body: JSON.stringify({ role }),
        });
        messages.push(tf("role.changed", { name: employee.name, role: ROLE_META[role].label }));
      }
      if (modeChanged) {
        await api(`/admin/employees/${employee.id}/work-mode`, {
          method: "PATCH",
          body: JSON.stringify({ workMode }),
        });
        messages.push(
          tf("workMode.changed", { name: employee.name, mode: t(`workMode.${workMode}` as TranslationKey) })
        );
      }
      onChanged(messages.join(" "));
      onClose();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open={Boolean(employee)} onClose={onClose} fullWidth maxWidth="xs">
      <DialogTitle>{t("role.changeTitle")}</DialogTitle>

      <DialogContent>
        <Stack spacing={2.5} sx={{ mt: 1 }}>
          {error && <Alert severity="error">{error}</Alert>}

          <Typography variant="body2" color="text.secondary">
            {employee?.name} · #{employee?.employeeNumber}
          </Typography>

          <FormControl fullWidth>
            <InputLabel>{t("common.role")}</InputLabel>
            <Select value={role} label={t("common.role")} onChange={(e) => setRole(e.target.value as Role)}>
              {ROLE_ORDER.map((value) => (
                <MenuItem key={value} value={value}>
                  {ROLE_META[value].label}
                </MenuItem>
              ))}
            </Select>
          </FormControl>

          <Typography variant="caption" color="text.secondary">
            {ROLE_META[role].help}
          </Typography>

          <FormControl fullWidth>
            <InputLabel>{t("workMode.label")}</InputLabel>
            <Select
              value={workMode}
              label={t("workMode.label")}
              onChange={(e) => setWorkMode(e.target.value as WorkMode)}
            >
              {WORK_MODES.map((value) => (
                <MenuItem key={value} value={value}>
                  {t(`workMode.${value}` as TranslationKey)}
                </MenuItem>
              ))}
            </Select>
          </FormControl>

          <Typography variant="caption" color="text.secondary">
            {t(`workMode.${workMode}.help` as TranslationKey)}
          </Typography>

          <Alert severity="info" variant="outlined">
            {t("role.appliesImmediately")}
          </Alert>
        </Stack>
      </DialogContent>

      <DialogActions>
        <Button onClick={onClose}>{t("common.cancel")}</Button>
        <Button
          variant="contained"
          onClick={() => void submit()}
          disabled={saving || (!roleChanged && !modeChanged)}
        >
          {saving ? t("common.saving") : t("role.save")}
        </Button>
      </DialogActions>
    </Dialog>
  );
}
