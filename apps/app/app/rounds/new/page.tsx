/** `/rounds/new` - create a round with its pool, region, approvers and deadlines. */

import { CreateRoundScreen } from "../../../components/app/screens/rounds";

export const metadata = { title: "Create a round - Tab" };

export default function NewRoundPage() {
  return <CreateRoundScreen />;
}
