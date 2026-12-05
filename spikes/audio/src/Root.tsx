import React from "react";
import { Composition } from "remotion";
import { SyncMarkerReel } from "./SyncMarkerReel";

export const AudioSpikeRoot: React.FC = () => {
  return (
    <Composition
      id="SyncMarkerReel"
      component={SyncMarkerReel as React.FC<Record<string, unknown>>}
      durationInFrames={360}
      fps={30}
      width={1080}
      height={1920}
      defaultProps={{ enableRemotionAudio: false }}
    />
  );
};
