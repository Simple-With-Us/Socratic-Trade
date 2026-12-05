import { ServerMetricsClient } from "./server-metrics-client";

export const metadata = {
  title: "Server Stats"
};

export default function ServerMetricsPage() {
  return <ServerMetricsClient />;
}
