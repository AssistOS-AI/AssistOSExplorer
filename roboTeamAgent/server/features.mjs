// The capabilities this RoboTeam has, advertised in the `robot_list` answer because an agent cannot list another
// agent's tools. Keep the list sorted; add a name only when the capability exists everywhere it is described.
//   pinRobot: startSimpleALATaskForRobot accepts pinRobot and every path honours it, including a continuation after a restart,
//   where a record whose pin disagrees with RoboTeam's own marker is refused; the task status reports pinned.
//   runActive: the task status reports whether the task's robot run may still be going.
//   stopByTaskId: the stop tools accept a taskId.
export const ROBOTEAM_FEATURES = Object.freeze(['pinRobot', 'runActive', 'securityOpinion', 'stopByTaskId']);
