import "./env";
import { app } from "./app";
import { dispatchReadyOrders } from "./dispatch";

const port = Number(process.env.PORT || 3000);

setInterval(() => {
  try {
    dispatchReadyOrders();
  } catch (error) {
    console.error("Dispatch worker iteration failed", error);
  }
}, 250);

app.listen(port, () => {
  console.log(`Tomato Live listening on http://localhost:${port}`);
  console.log(`OpenAPI docs: http://localhost:${port}/docs`);
});
