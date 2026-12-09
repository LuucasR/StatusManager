import { CheckRounded, ContentCopyRounded, DownloadRounded, TerminalRounded } from "@mui/icons-material";
import { Box, Button, IconButton, Paper, Stack, Tab, Tabs, Tooltip, Typography } from "@mui/material";
import { useState } from "react";
import { t } from "../../i18n";

/** Packed from tools/claude-skill by scripts/pack-skill.mjs at build time. */
const ZIP_URL = `${import.meta.env.BASE_URL}downloads/statusmanager-skill.zip`;

const INSTALL = {
  windows: `Expand-Archive "$HOME\\Downloads\\statusmanager-skill.zip" "$HOME\\.claude\\skills" -Force`,
  unix: `mkdir -p ~/.claude/skills && unzip -o ~/Downloads/statusmanager-skill.zip -d ~/.claude/skills`,
};
const LOGIN = `! node "$HOME/.claude/skills/statusmanager/sm.mjs" login`;
const EXAMPLE = "/statusmanager mové todas las tareas del grupo Day two a En progreso";

function Command({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Box className="skill-command">
      <Box component="code" sx={{ flex: 1, minWidth: 0 }}>
        {text}
      </Box>
      <Tooltip title={copied ? t("skill.copied") : t("skill.copy")}>
        <IconButton
          size="small"
          aria-label={t("skill.copy")}
          onClick={() => {
            void navigator.clipboard?.writeText(text).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            });
          }}
        >
          {copied ? <CheckRounded fontSize="small" /> : <ContentCopyRounded fontSize="small" />}
        </IconButton>
      </Tooltip>
    </Box>
  );
}

/**
 * The /statusmanager skill for Claude Code: a fixed card on the Downloads tab,
 * not a row admins manage, because the file ships with the app itself.
 */
export default function ClaudeSkillCard() {
  const [os, setOs] = useState<"windows" | "unix">(
    navigator.userAgent.includes("Windows") ? "windows" : "unix"
  );

  return (
    <Paper className="status-card skill-card" elevation={0} sx={{ mt: 3 }}>
      <Stack direction={{ xs: "column", sm: "row" }} spacing={2} sx={{ alignItems: { sm: "center" } }}>
        <Box className="skill-icon" aria-hidden>
          <TerminalRounded />
        </Box>
        <Box sx={{ flex: 1 }}>
          <Typography variant="h6" sx={{ fontWeight: 800 }}>
            {t("skill.title")}
          </Typography>
          <Typography color="text.secondary">{t("skill.subtitle")}</Typography>
        </Box>
        <Button
          variant="contained"
          startIcon={<DownloadRounded />}
          href={ZIP_URL}
          download="statusmanager-skill.zip"
        >
          {t("skill.download")}
        </Button>
      </Stack>

      <Box component="ol" className="skill-steps">
        <li>
          <Typography sx={{ fontWeight: 700 }}>{t("skill.step1")}</Typography>
          <Typography variant="body2" color="text.secondary">
            {t("skill.step1Hint")}
          </Typography>
        </li>
        <li>
          <Typography sx={{ fontWeight: 700 }}>{t("skill.step2")}</Typography>
          <Tabs value={os} onChange={(_event, value) => setOs(value)} sx={{ minHeight: 36, mb: 0.5 }}>
            <Tab value="windows" label="Windows (PowerShell)" sx={{ minHeight: 36, textTransform: "none" }} />
            <Tab value="unix" label="macOS / Linux" sx={{ minHeight: 36, textTransform: "none" }} />
          </Tabs>
          <Command text={INSTALL[os]} />
          <Typography variant="body2" color="text.secondary">
            {t("skill.step2Hint")}
          </Typography>
        </li>
        <li>
          <Typography sx={{ fontWeight: 700 }}>{t("skill.step3")}</Typography>
          <Typography variant="body2" color="text.secondary">
            {t("skill.step3Hint")}
          </Typography>
        </li>
        <li>
          <Typography sx={{ fontWeight: 700 }}>{t("skill.step4")}</Typography>
          <Command text={LOGIN} />
          <Typography variant="body2" color="text.secondary">
            {t("skill.step4Hint")}
          </Typography>
        </li>
        <li>
          <Typography sx={{ fontWeight: 700 }}>{t("skill.step5")}</Typography>
          <Command text={EXAMPLE} />
          <Typography variant="body2" color="text.secondary">
            {t("skill.step5Hint")}
          </Typography>
        </li>
      </Box>
    </Paper>
  );
}
