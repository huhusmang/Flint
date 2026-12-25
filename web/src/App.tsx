import { AppShell } from "./components/AppShell";
import { NewAuditDrawer } from "./components/NewAuditDrawer";
import { AppProvider, useApp } from "./lib/store";
import { ChatView } from "./views/ChatView";
import { DoctorView } from "./views/DoctorView";
import { FindingsView } from "./views/FindingsView";
import { LiveView } from "./views/LiveView";
import { OverviewView } from "./views/OverviewView";
import { ProjectsView } from "./views/ProjectsView";
import { ProvidersView } from "./views/ProvidersView";
import { RolesView } from "./views/RolesView";
import { SkillsView } from "./views/SkillsView";

function ViewRouter() {
  const { state } = useApp();
  switch (state.view) {
    case "overview":
      return <OverviewView />;
    case "projects":
      return <ProjectsView />;
    case "chat":
      return <ChatView />;
    case "live":
      return <LiveView key={state.activeRunId} />;
    case "findings":
      return <FindingsView key={state.activeRunId} />;
    case "providers":
      return <ProvidersView />;
    case "roles":
      return <RolesView />;
    case "skills":
      return <SkillsView />;
    case "doctor":
      return <DoctorView />;
    default:
      return <OverviewView />;
  }
}

export function App() {
  return (
    <AppProvider>
      <AppShell>
        <ViewRouter />
      </AppShell>
      <NewAuditDrawer />
    </AppProvider>
  );
}
