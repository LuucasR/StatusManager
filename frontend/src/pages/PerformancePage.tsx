import { GavelRounded, HowToRegRounded, InsightsRounded, WorkHistoryRounded } from "@mui/icons-material";
import type { SvgIconComponent } from "@mui/icons-material";
import { Box, Container, Tab, Tabs, Typography } from "@mui/material";
import { Navigate, useLocation, useNavigate, useOutletContext, useParams } from "react-router-dom";
import type { AppOutletContext } from "../layouts/AppLayout";
import { isStaff } from "../components/roles";
import FreelanceHoursPage from "./FreelanceHoursPage";
import { t, type TranslationKey } from "../i18n";
import SummaryPage from "./SummaryPage";
import AttendancePage from "./AttendancePage";
import WarningsPage from "./WarningsPage";

export const PERFORMANCE_TABS = ["attendance", "warnings", "summary", "freelance"] as const;
type PerformanceTab = (typeof PERFORMANCE_TABS)[number];

const TAB_META: Record<PerformanceTab, { key: TranslationKey; Icon: SvgIconComponent }> = {
  attendance: { key: "nav.attendance", Icon: HowToRegRounded },
  warnings: { key: "nav.warnings", Icon: GavelRounded },
  summary: { key: "nav.summary", Icon: InsightsRounded },
  freelance: { key: "nav.freelance", Icon: WorkHistoryRounded },
};

/** Tabs only the staff (admin, supervisor) gets: the freelancers' hours are for whoever pays them. */
const STAFF_TABS: readonly PerformanceTab[] = ["freelance"];

/**
 * "Performance": attendance, warnings and the personal summary, one sidebar
 * entry with a tab each (/performance/:tab). The pages themselves are the same
 * ones that used to have an entry of their own; their old paths redirect here.
 */
export default function PerformancePage() {
  const { tab } = useParams();
  const { search } = useLocation();
  const navigate = useNavigate();
  const { me } = useOutletContext<AppOutletContext>();

  // Until the role is known the staff tabs stay hidden, but a deep link to one
  // is not bounced away while it loads.
  const staff = isStaff(me?.role);
  const tabs = PERFORMANCE_TABS.filter((value) => staff || !STAFF_TABS.includes(value));

  const current = (PERFORMANCE_TABS as readonly string[]).includes(tab ?? "")
    ? (tab as PerformanceTab)
    : null;
  if (!current || (me && !staff && STAFF_TABS.includes(current))) {
    return <Navigate to={{ pathname: `/performance/${PERFORMANCE_TABS[0]}`, search }} replace />;
  }

  return (
    <Box>
      <Container maxWidth="lg" sx={{ pt: 4 }}>
        <Box className="page-heading">
          <Typography variant="h4" sx={{ fontWeight: 800 }}>
            {t("nav.performance")}
          </Typography>
        </Box>
        <Tabs
          value={current}
          onChange={(_, next: PerformanceTab) => navigate(`/performance/${next}`)}
          variant="scrollable"
          allowScrollButtonsMobile
          sx={{ mt: 2, borderBottom: 1, borderColor: "divider" }}
        >
          {tabs.map((value) => {
            const { key, Icon } = TAB_META[value];
            return <Tab key={value} value={value} label={t(key)} icon={<Icon />} iconPosition="start" />;
          })}
        </Tabs>
      </Container>

      {current === "attendance" && <AttendancePage />}
      {current === "warnings" && <WarningsPage />}
      {current === "summary" && <SummaryPage />}
      {current === "freelance" && staff && <FreelanceHoursPage />}
    </Box>
  );
}
