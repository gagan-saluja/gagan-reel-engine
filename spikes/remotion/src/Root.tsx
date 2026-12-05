import React from "react";
import { Composition } from "remotion";
import { InfographicSpike } from "./InfographicSpike";
import { IntegratedReelDemo, type IntegratedDemoProps } from "./IntegratedReelDemo";

export const SpikeRoot: React.FC = () => {
  return (
    <>
      <Composition
        id="InfographicSpike"
        component={InfographicSpike}
        durationInFrames={360}
        fps={30}
        width={1080}
        height={1920}
      />
      <Composition
        id="IntegratedReelDemo"
        component={IntegratedReelDemo as React.FC<Record<string, unknown>>}
        durationInFrames={390}
        fps={30}
        width={1080}
        height={1920}
        defaultProps={{}}
      />
    </>
  );
};
